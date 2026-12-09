#include <jni.h>

#include "llama.h"
#include "ggml-backend.h"
#include "gguf.h"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <fstream>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

namespace {

std::mutex g_model_mutex;
std::mutex g_request_mutex;
std::mutex g_metrics_mutex;
std::atomic<bool> g_cancelled{false};
std::atomic<float> g_load_progress{0.0F};
llama_model * g_model = nullptr;
llama_context * g_context = nullptr;
uint32_t g_context_n_ctx = 0;
int32_t g_context_threads = 0;
std::vector<llama_token> g_cached_tokens;
std::string g_model_path;
std::string g_active_backend;
std::string g_fallback_reason;
std::string g_gpu_device;
bool g_model_eager = false;
int32_t g_configured_gpu_layers = 0;
int32_t g_offloaded_layers = 0;
int32_t g_cpu_threads = 0;
double g_first_token_ms = 0.0;
double g_first_text_ms = 0.0;
double g_prefill_tokens_per_second = 0.0;
double g_decode_tokens_per_second = 0.0;
int32_t g_last_input_tokens = 0;
int32_t g_last_output_tokens = 0;
bool g_reused_conversation = false;
size_t g_gpu_free_bytes = 0;
size_t g_gpu_total_bytes = 0;
std::string g_request_id;
std::vector<std::string> g_recent_cancelled_ids;
std::atomic<uint64_t> g_seed_counter{1};
std::once_flag g_backend_once;
std::once_flag g_gpu_probe_once;
std::atomic<bool> g_gpu_available_cached{false};
std::string g_metrics_json_snapshot;

std::string runtime_metrics_json();
void publish_runtime_metrics_locked();

struct SamplerDeleter {
    void operator()(llama_sampler * value) const { llama_sampler_free(value); }
};

using SamplerPtr = std::unique_ptr<llama_sampler, SamplerDeleter>;

struct BatchGuard {
    llama_batch batch;
    explicit BatchGuard(int32_t capacity) : batch(llama_batch_init(std::max(1, capacity), 0, 1)) {}
    ~BatchGuard() { llama_batch_free(batch); }
    BatchGuard(const BatchGuard &) = delete;
    BatchGuard & operator=(const BatchGuard &) = delete;
};

uint32_t next_sampling_seed() {
    const uint64_t now = static_cast<uint64_t>(
        std::chrono::high_resolution_clock::now().time_since_epoch().count()
    );
    uint64_t mixed = now ^ (g_seed_counter.fetch_add(1, std::memory_order_relaxed) * 0x9E3779B97F4A7C15ULL);
    mixed = (mixed ^ (mixed >> 30)) * 0xBF58476D1CE4E5B9ULL;
    mixed = (mixed ^ (mixed >> 27)) * 0x94D049BB133111EBULL;
    mixed ^= (mixed >> 31);
    const uint32_t seed = static_cast<uint32_t>(mixed);
    return seed == LLAMA_DEFAULT_SEED ? (seed ^ 0xA5A55A5AU) : seed;
}

void free_context_locked() {
    if (g_context != nullptr) {
        llama_free(g_context);
        g_context = nullptr;
    }
    g_context_n_ctx = 0;
    g_context_threads = 0;
    g_cached_tokens.clear();
}

std::string from_jstring(JNIEnv * env, jstring value) {
    if (value == nullptr) return {};
    const jchar * chars = env->GetStringChars(value, nullptr);
    if (chars == nullptr) throw std::runtime_error("local_model_string_invalid");
    const jsize length = env->GetStringLength(value);
    std::string result;
    result.reserve(static_cast<size_t>(length) * 3);
    for (jsize index = 0; index < length; ++index) {
        uint32_t code_point = chars[index];
        if (code_point >= 0xD800 && code_point <= 0xDBFF && index + 1 < length) {
            const uint32_t low = chars[index + 1];
            if (low >= 0xDC00 && low <= 0xDFFF) {
                code_point = 0x10000 + ((code_point - 0xD800) << 10) + (low - 0xDC00);
                ++index;
            }
        }
        if (code_point <= 0x7F) {
            result.push_back(static_cast<char>(code_point));
        } else if (code_point <= 0x7FF) {
            result.push_back(static_cast<char>(0xC0 | (code_point >> 6)));
            result.push_back(static_cast<char>(0x80 | (code_point & 0x3F)));
        } else if (code_point <= 0xFFFF) {
            result.push_back(static_cast<char>(0xE0 | (code_point >> 12)));
            result.push_back(static_cast<char>(0x80 | ((code_point >> 6) & 0x3F)));
            result.push_back(static_cast<char>(0x80 | (code_point & 0x3F)));
        } else {
            result.push_back(static_cast<char>(0xF0 | (code_point >> 18)));
            result.push_back(static_cast<char>(0x80 | ((code_point >> 12) & 0x3F)));
            result.push_back(static_cast<char>(0x80 | ((code_point >> 6) & 0x3F)));
            result.push_back(static_cast<char>(0x80 | (code_point & 0x3F)));
        }
    }
    env->ReleaseStringChars(value, chars);
    return result;
}

size_t utf8_complete_prefix_length(const std::string & data) {
    const size_t len = data.size();
    if (len == 0) return 0;
    const size_t scan_limit = std::min<size_t>(len, 4);
    size_t back = 0;
    while (back < scan_limit) {
        const unsigned char byte = static_cast<unsigned char>(data[len - 1 - back]);
        if ((byte & 0xC0U) != 0x80U) {
            size_t expected = 1;
            if ((byte & 0x80U) == 0x00U) expected = 1;
            else if ((byte & 0xE0U) == 0xC0U) expected = 2;
            else if ((byte & 0xF0U) == 0xE0U) expected = 3;
            else if ((byte & 0xF8U) == 0xF0U) expected = 4;
            else return len;
            const size_t start = len - 1 - back;
            return (start + expected > len) ? start : len;
        }
        ++back;
    }
    return len;
}

jstring to_jstring_with_cache(
    JNIEnv * env,
    jclass string_class,
    jmethodID constructor,
    jstring charset,
    const char * data,
    size_t size
) {
    jbyteArray bytes = env->NewByteArray(static_cast<jsize>(size));
    if (bytes == nullptr) return nullptr;
    if (size > 0) {
        env->SetByteArrayRegion(bytes, 0, static_cast<jsize>(size), reinterpret_cast<const jbyte *>(data));
    }
    auto result = static_cast<jstring>(env->NewObject(string_class, constructor, bytes, charset));
    env->DeleteLocalRef(bytes);
    if (env->ExceptionCheck()) {
        env->ExceptionClear();
        if (result != nullptr) env->DeleteLocalRef(result);
        return nullptr;
    }
    return result;
}

jstring to_jstring(JNIEnv * env, const std::string & value) {
    jclass string_class = env->FindClass("java/lang/String");
    if (string_class == nullptr) {
        if (env->ExceptionCheck()) env->ExceptionClear();
        throw std::runtime_error("local_model_string_alloc_failed");
    }
    jmethodID constructor = env->GetMethodID(string_class, "<init>", "([BLjava/lang/String;)V");
    jstring charset = env->NewStringUTF("UTF-8");
    jstring result = (constructor != nullptr && charset != nullptr)
        ? to_jstring_with_cache(env, string_class, constructor, charset, value.data(), value.size())
        : nullptr;
    if (charset != nullptr) env->DeleteLocalRef(charset);
    env->DeleteLocalRef(string_class);
    if (result == nullptr) {
        if (env->ExceptionCheck()) env->ExceptionClear();
        jstring empty = env->NewStringUTF("");
        if (empty != nullptr) return empty;
        throw std::runtime_error("local_model_string_alloc_failed");
    }
    return result;
}

std::vector<std::string> from_jstring_array(JNIEnv * env, jobjectArray values) {
    const jsize length = values == nullptr ? 0 : env->GetArrayLength(values);
    std::vector<std::string> result;
    result.reserve(static_cast<size_t>(length));
    for (jsize index = 0; index < length; ++index) {
        auto value = static_cast<jstring>(env->GetObjectArrayElement(values, index));
        result.push_back(from_jstring(env, value));
        env->DeleteLocalRef(value);
    }
    return result;
}

void throw_java(JNIEnv * env, const char * code) {
    if (env == nullptr || env->ExceptionCheck()) return;
    jclass exception = env->FindClass("java/lang/IllegalStateException");
    if (exception != nullptr) {
        env->ThrowNew(exception, code);
        env->DeleteLocalRef(exception);
    }
}

bool abort_requested(void *) {
    return g_cancelled.load(std::memory_order_relaxed);
}

bool continue_loading(float progress, void *) {
    g_load_progress.store(std::clamp(progress, 0.0F, 1.0F), std::memory_order_relaxed);
    return !g_cancelled.load(std::memory_order_relaxed);
}

void begin_request(const std::string & request_id) {
    std::lock_guard<std::mutex> lock(g_request_mutex);
    g_request_id = request_id;
    bool already_cancelled = false;
    if (!request_id.empty()) {
        auto it = std::find(g_recent_cancelled_ids.begin(), g_recent_cancelled_ids.end(), request_id);
        if (it != g_recent_cancelled_ids.end()) {
            g_recent_cancelled_ids.erase(it);
            already_cancelled = true;
        }
    }
    g_cancelled.store(already_cancelled, std::memory_order_relaxed);
}

void end_request() {
    std::lock_guard<std::mutex> lock(g_request_mutex);
    g_request_id.clear();
    g_cancelled.store(false, std::memory_order_relaxed);
}

void ensure_backend() {
    std::call_once(g_backend_once, [] {
        // llama.cpp can otherwise emit model metadata, paths, and prompt-related diagnostics.
        llama_log_set([](ggml_log_level, const char *, void *) {}, nullptr);
        llama_backend_init();
    });
}

int32_t gguf_layer_count(const std::string & path) {
    gguf_init_params params{};
    params.no_alloc = true;
    gguf_context * metadata = gguf_init_from_file(path.c_str(), params);
    if (metadata == nullptr) throw std::runtime_error("local_model_metadata_failed");
    const int64_t architecture_key = gguf_find_key(metadata, "general.architecture");
    if (architecture_key < 0 || gguf_get_kv_type(metadata, architecture_key) != GGUF_TYPE_STRING) {
        gguf_free(metadata);
        throw std::runtime_error("local_model_architecture_missing");
    }
    const std::string block_key = std::string(gguf_get_val_str(metadata, architecture_key)) + ".block_count";
    const int64_t key = gguf_find_key(metadata, block_key.c_str());
    int32_t result = 0;
    if (key >= 0) {
        switch (gguf_get_kv_type(metadata, key)) {
            case GGUF_TYPE_UINT32: result = static_cast<int32_t>(gguf_get_val_u32(metadata, key)); break;
            case GGUF_TYPE_INT32: result = gguf_get_val_i32(metadata, key); break;
            case GGUF_TYPE_UINT64: result = static_cast<int32_t>(gguf_get_val_u64(metadata, key)); break;
            case GGUF_TYPE_INT64: result = static_cast<int32_t>(gguf_get_val_i64(metadata, key)); break;
            default: break;
        }
    }
    gguf_free(metadata);
    if (result <= 0 || result > 1000) throw std::runtime_error("local_model_layer_count_invalid");
    return result;
}

void refresh_gpu_info() {
    g_gpu_device.clear();
    g_gpu_free_bytes = 0;
    g_gpu_total_bytes = 0;
    for (size_t index = 0; index < ggml_backend_dev_count(); ++index) {
        ggml_backend_dev_t device = ggml_backend_dev_get(index);
        const auto type = ggml_backend_dev_type(device);
        if (type != GGML_BACKEND_DEVICE_TYPE_GPU && type != GGML_BACKEND_DEVICE_TYPE_IGPU) continue;
        g_gpu_device = ggml_backend_dev_description(device);
        ggml_backend_dev_memory(device, &g_gpu_free_bytes, &g_gpu_total_bytes);
        break;
    }
}

bool probe_gpu_available_nonblocking() {
    std::call_once(g_gpu_probe_once, [] {
        ensure_backend();
        bool found_gpu = false;
        if (llama_supports_gpu_offload()) {
            for (size_t index = 0; index < ggml_backend_dev_count(); ++index) {
                ggml_backend_dev_t device = ggml_backend_dev_get(index);
                const auto type = ggml_backend_dev_type(device);
                if (type == GGML_BACKEND_DEVICE_TYPE_GPU || type == GGML_BACKEND_DEVICE_TYPE_IGPU) {
                    const char * description = ggml_backend_dev_description(device);
                    if (description != nullptr && description[0] != '\0') {
                        found_gpu = true;
                        break;
                    }
                }
            }
        }
        g_gpu_available_cached.store(found_gpu, std::memory_order_release);
    });
    return g_gpu_available_cached.load(std::memory_order_acquire);
}

void ensure_model(const std::string & path, bool eager, int32_t requested_gpu_layers, int32_t cpu_threads) {
    // An eager instance satisfies ordinary inference too. A mmap instance must be reloaded when
    // the user explicitly requests that all model weights be read into process memory.
    if (g_model != nullptr && g_model_path == path && g_configured_gpu_layers == requested_gpu_layers
            && g_cpu_threads == cpu_threads && (!eager || g_model_eager)) {
        g_load_progress.store(1.0F, std::memory_order_relaxed);
        return;
    }
    g_load_progress.store(0.0F, std::memory_order_relaxed);
    free_context_locked();
    if (g_model != nullptr) {
        llama_model_free(g_model);
        g_model = nullptr;
        g_model_path.clear();
        g_active_backend.clear();
        g_fallback_reason.clear();
        g_model_eager = false;
    }
    int32_t gpu_layers = requested_gpu_layers;
    g_fallback_reason.clear();
    if (gpu_layers > 0) {
        refresh_gpu_info();
        if (!llama_supports_gpu_offload() || g_gpu_device.empty()) {
            gpu_layers = 0;
            g_fallback_reason = "gpu_unavailable";
        }
    } else {
        g_gpu_device.clear();
        g_gpu_free_bytes = 0;
        g_gpu_total_bytes = 0;
    }
    llama_model_params params = llama_model_default_params();
    // A non-null, empty device list prevents CPU-only loads from probing broken OEM/emulator
    // Vulkan devices. llama.cpp otherwise enumerates every GPU even when n_gpu_layers is zero.
    ggml_backend_dev_t no_offload_devices[] = {nullptr};
    params.n_gpu_layers = gpu_layers;
    if (gpu_layers == 0) params.devices = no_offload_devices;
    params.use_mmap = !eager;
    params.use_mlock = false;
    params.progress_callback = continue_loading;
    g_model = llama_model_load_from_file(path.c_str(), params);
    if (g_model == nullptr && gpu_layers > 16 && !g_cancelled.load(std::memory_order_relaxed)) {
        // Full GPU offload can exceed VRAM on mid-RAM devices; retry partial offload before dropping to CPU.
        const int32_t reduced_layers = std::max(1, std::min(16, gpu_layers / 2));
        params.n_gpu_layers = reduced_layers;
        params.devices = nullptr;
        g_load_progress.store(0.0F, std::memory_order_relaxed);
        g_model = llama_model_load_from_file(path.c_str(), params);
        if (g_model != nullptr) {
            gpu_layers = reduced_layers;
            g_fallback_reason = "gpu_layers_reduced";
        }
    }
    if (g_model == nullptr && gpu_layers > 0 && !g_cancelled.load(std::memory_order_relaxed)) {
        params.n_gpu_layers = 0;
        params.devices = no_offload_devices;
        g_load_progress.store(0.0F, std::memory_order_relaxed);
        g_model = llama_model_load_from_file(path.c_str(), params);
        if (g_model != nullptr) {
            gpu_layers = 0;
            g_fallback_reason = "gpu_model_load_failed";
        }
    }
    if (g_model == nullptr) {
        if (g_cancelled.load(std::memory_order_relaxed)) throw std::runtime_error("local_inference_cancelled");
        throw std::runtime_error("local_model_load_failed");
    }
    g_model_path = path;
    g_configured_gpu_layers = requested_gpu_layers;
    const int32_t model_layers = llama_model_n_layer(g_model);
    g_offloaded_layers = gpu_layers > 0 ? std::min(gpu_layers, model_layers) : 0;
    g_cpu_threads = std::max(1, cpu_threads);
    g_active_backend = g_offloaded_layers > 0
        ? (g_offloaded_layers >= model_layers ? "GPU" : "GPU+CPU")
        : "CPU";
    g_model_eager = eager;
    g_load_progress.store(1.0F, std::memory_order_relaxed);
    publish_runtime_metrics_locked();
}

std::string model_metadata(const char * key) {
    std::vector<char> buffer(128);
    int32_t written = llama_model_meta_val_str(g_model, key, buffer.data(), buffer.size());
    if (written < 0) {
        buffer.resize(static_cast<size_t>(-written) + 1);
        written = llama_model_meta_val_str(g_model, key, buffer.data(), buffer.size());
    }
    return written > 0 ? std::string(buffer.data(), static_cast<size_t>(written)) : std::string();
}

bool is_gemma4_template(const std::string & architecture, const char * raw_template) {
    if (architecture.rfind("gemma4", 0) == 0) return true;
    if (raw_template != nullptr) {
        if (std::strstr(raw_template, "<|turn>") != nullptr || std::strstr(raw_template, "<turn|>") != nullptr) {
            return true;
        }
    }
    return false;
}

std::string format_gemma4_chat_template(
    const std::vector<std::string> & roles,
    const std::vector<std::string> & contents,
    bool enable_thinking
) {
    std::string system_text;
    for (size_t index = 0; index < roles.size(); ++index) {
        if (roles[index] != "system" || contents[index].empty()) continue;
        if (!system_text.empty()) system_text += "\n\n";
        system_text += contents[index];
    }

    std::string result;
    result.reserve(512);
    if (enable_thinking || !system_text.empty()) {
        result += "<|turn>system\n";
        if (enable_thinking) {
            result += "<|think|>\n";
        }
        result += system_text;
        result += "<turn|>\n";
    }
    for (size_t index = 0; index < roles.size(); ++index) {
        if (roles[index] == "system") continue;
        const bool is_model = (roles[index] == "assistant" || roles[index] == "model");
        const char * mapped_role = is_model ? "model" : "user";
        result += "<|turn>";
        result += mapped_role;
        result += "\n";
        // Match the empty thought channel header emitted at generation time when thinking is
        // disabled so multi-turn prompts stay 100% prefix-aligned with g_cached_tokens.
        if (is_model && !enable_thinking && contents[index].find("<|channel>") == std::string::npos) {
            result += "<|channel>thought\n<channel|>";
        }
        result += contents[index];
        result += "<turn|>\n";
    }
    result += "<|turn>model\n";
    if (!enable_thinking) {
        result += "<|channel>thought\n<channel|>";
    }
    return result;
}

bool is_stop_control_piece(const std::string & piece) {
    return piece == "<turn|>"
        || piece == "<|turn>"
        || piece == "<end_of_turn>"
        || piece == "<start_of_turn>"
        || piece == "<|im_end|>"
        || piece == "<|im_start|>"
        || piece == "<|eot_id|>"
        || piece == "<|end_of_text|>"
        || piece == "<|endoftext|>"
        || piece == "<eos>"
        || piece == "</s>";
}

bool is_allowed_control_piece(const std::string & piece) {
    return piece == "<think>"
        || piece == "</think>"
        || piece == "<|channel>"
        || piece == "<channel|>"
        || piece == "<|call>"
        || piece == "<call|>"
        || piece == "<|\"|>"
        || piece == "<|thought>"
        || piece == "<thought|>"
        || piece == "<|thought|>"
        || piece == "</|thought|>"
        || piece == "<tool_call>"
        || piece == "</tool_call>"
        || piece == "<start_function_call>"
        || piece == "<end_function_call>"
        || piece == "<escape>"
        || piece == "</escape>";
}

std::string trim_ascii_ws(const std::string & value) {
    size_t start = 0;
    while (start < value.size()) {
        const char ch = value[start];
        if (ch == ' ' || ch == '\n' || ch == '\r' || ch == '\t') ++start;
        else break;
    }
    size_t end = value.size();
    while (end > start) {
        const char ch = value[end - 1];
        if (ch == ' ' || ch == '\n' || ch == '\r' || ch == '\t') --end;
        else break;
    }
    return value.substr(start, end - start);
}

std::string prompt_pre_opened_think_tag(const std::string & prompt) {
    size_t trimmed_end = prompt.size();
    while (trimmed_end > 0) {
        const char ch = prompt[trimmed_end - 1];
        if (ch == ' ' || ch == '\n' || ch == '\r' || ch == '\t') {
            --trimmed_end;
        } else {
            break;
        }
    }
    const auto ends_with = [&](const char * suffix) -> bool {
        const size_t suffix_len = std::strlen(suffix);
        return trimmed_end >= suffix_len
            && prompt.compare(trimmed_end - suffix_len, suffix_len, suffix) == 0;
    };
    if (ends_with("<think>")) return "<think>";
    if (ends_with("<|channel>thought")) return "<|channel>thought\n";
    if (ends_with("<|thought>")) return "<|thought>";
    if (ends_with("<|thought|>")) return "<|thought|>";
    return std::string();
}

std::string format_with_llama_template(
    const char * raw_template,
    const std::string & architecture,
    const std::vector<std::string> & roles,
    const std::vector<std::string> & contents
) {
    std::vector<llama_chat_message> messages;
    messages.reserve(roles.size());
    for (size_t index = 0; index < roles.size(); ++index) {
        messages.push_back({roles[index].c_str(), contents[index].c_str()});
    }
    const char * chat_template = raw_template;
    int32_t required = chat_template == nullptr
        ? 0
        : llama_chat_apply_template(chat_template, messages.data(), messages.size(), true, nullptr, 0);
    if (required <= 0) {
        // llama_chat_apply_template intentionally supports a bounded template set. Newer GGUFs can
        // carry valid Jinja that is not recognized yet, so select a conservative built-in family.
        chat_template = architecture.find("gemma") != std::string::npos ? "gemma" : "chatml";
        required = llama_chat_apply_template(chat_template, messages.data(), messages.size(), true, nullptr, 0);
    }
    if (required <= 0) {
        std::string fallback;
        for (size_t index = 0; index < roles.size(); ++index) {
            fallback += roles[index];
            fallback += ": ";
            fallback += contents[index];
            fallback += "\n";
        }
        fallback += "assistant: ";
        return fallback;
    }
    std::vector<char> formatted(static_cast<size_t>(required) + 1);
    int32_t written = llama_chat_apply_template(
        chat_template,
        messages.data(),
        messages.size(),
        true,
        formatted.data(),
        static_cast<int32_t>(formatted.size())
    );
    if (written < 0 || written > static_cast<int32_t>(formatted.size())) {
        throw std::runtime_error("local_model_chat_template_failed");
    }
    return std::string(formatted.data(), static_cast<size_t>(written));
}

std::string apply_chat_template(
    const std::vector<std::string> & roles,
    const std::vector<std::string> & contents,
    bool enable_thinking
) {
    const char * raw_template = llama_model_chat_template(g_model, nullptr);
    const std::string architecture = model_metadata("general.architecture");
    if (is_gemma4_template(architecture, raw_template)) {
        return format_gemma4_chat_template(roles, contents, enable_thinking);
    }

    std::string result = format_with_llama_template(raw_template, architecture, roles, contents);

    // Suppress hidden <think> reasoning loops for Qwen3/Qwen3.5/DeepSeek thinking GGUFs when
    // enable_thinking is false so TTFT and token budgets go directly into the visible answer,
    // while keeping prior assistant turns prefix-aligned with g_cached_tokens for 100% KV reuse.
    if (!enable_thinking && raw_template != nullptr) {
        const bool template_uses_think = std::strstr(raw_template, "enable_thinking") != nullptr
            || std::strstr(raw_template, "<think>") != nullptr;
        if (template_uses_think) {
            size_t trimmed_end = result.size();
            while (trimmed_end > 0) {
                const char ch = result[trimmed_end - 1];
                if (ch == ' ' || ch == '\n' || ch == '\r' || ch == '\t') {
                    --trimmed_end;
                } else {
                    break;
                }
            }
            const std::string close_marker = "</think>";
            const std::string open_marker = "<think>";
            const bool ends_with_close = trimmed_end >= close_marker.size()
                && result.compare(trimmed_end - close_marker.size(), close_marker.size(), close_marker) == 0;
            const bool ends_with_open = trimmed_end >= open_marker.size()
                && result.compare(trimmed_end - open_marker.size(), open_marker.size(), open_marker) == 0;
            if (!ends_with_close) {
                const std::string history_prefix = ends_with_open ? "<think>\n</think>\n\n" : "<think>\n\n</think>\n\n";
                bool has_unprefixed_history_assistant = false;
                std::vector<std::string> aligned_contents = contents;
                for (size_t index = 0; index < roles.size(); ++index) {
                    if ((roles[index] == "assistant" || roles[index] == "model")
                        && contents[index].find("<think>") == std::string::npos
                        && contents[index].find("</think>") == std::string::npos) {
                        aligned_contents[index] = history_prefix + contents[index];
                        has_unprefixed_history_assistant = true;
                    }
                }
                if (has_unprefixed_history_assistant) {
                    std::string aligned = format_with_llama_template(raw_template, architecture, roles, aligned_contents);
                    if (aligned.find("<think><think>") == std::string::npos
                        && aligned.find("<think>\n<think>") == std::string::npos) {
                        result = std::move(aligned);
                    }
                }
                if (ends_with_open) {
                    result += (!result.empty() && result.back() == '\n') ? "</think>\n\n" : "\n</think>\n\n";
                } else {
                    result += "<think>\n\n</think>\n\n";
                }
            }
        }
    }
    return result;
}

std::vector<llama_token> tokenize(const llama_vocab * vocab, const std::string & prompt) {
    int32_t required = llama_tokenize(vocab, prompt.data(), prompt.size(), nullptr, 0, true, true);
    if (required >= 0) throw std::runtime_error("local_model_tokenize_failed");
    std::vector<llama_token> tokens(static_cast<size_t>(-required));
    int32_t written = llama_tokenize(
        vocab,
        prompt.data(),
        prompt.size(),
        tokens.data(),
        static_cast<int32_t>(tokens.size()),
        true,
        true
    );
    if (written < 0) throw std::runtime_error("local_model_tokenize_failed");
    tokens.resize(static_cast<size_t>(written));
    return tokens;
}

std::string token_piece(const llama_vocab * vocab, llama_token token) {
    std::vector<char> buffer(256);
    int32_t written = llama_token_to_piece(vocab, token, buffer.data(), buffer.size(), 0, true);
    if (written < 0) {
        buffer.resize(static_cast<size_t>(-written));
        written = llama_token_to_piece(vocab, token, buffer.data(), buffer.size(), 0, true);
    }
    if (written < 0) throw std::runtime_error("local_model_detokenize_failed");
    return {buffer.data(), static_cast<size_t>(written)};
}

uint32_t bucket_context_size(uint64_t required_context, uint32_t context_limit) {
    uint32_t bucket = context_limit;
    if (required_context <= 2048U) bucket = 2048U;
    else if (required_context <= 4096U) bucket = 4096U;
    else if (required_context <= 8192U) bucket = 8192U;
    return std::min(context_limit, std::max<uint32_t>(512U, bucket));
}

void ensure_context_locked(uint32_t target_n_ctx, int32_t threads, uint32_t hardware_threads) {
    if (g_context != nullptr && g_context_n_ctx >= target_n_ctx && g_context_threads == threads) {
        return;
    }
    free_context_locked();
    llama_context_params context_params = llama_context_default_params();
    context_params.n_ctx = target_n_ctx;
    context_params.n_batch = std::min<uint32_t>(target_n_ctx, 1024U);
    context_params.n_ubatch = std::min<uint32_t>(context_params.n_batch, 512U);
    context_params.n_seq_max = 2;
    context_params.kv_unified = true;
    context_params.flash_attn_type = LLAMA_FLASH_ATTN_TYPE_AUTO;
    context_params.type_k = GGML_TYPE_Q8_0;
    context_params.type_v = GGML_TYPE_Q8_0;
    context_params.n_threads = threads;
    context_params.n_threads_batch = std::max(threads, std::min<int32_t>(static_cast<int32_t>(hardware_threads), 8));
    context_params.abort_callback = abort_requested;
    context_params.abort_callback_data = nullptr;
    context_params.no_perf = false;

    g_context = llama_init_from_model(g_model, context_params);
    if (g_context == nullptr) {
        // Architectures that disable Flash Attention reject quantized V cache; fall back cleanly to F16 KV.
        context_params.type_k = GGML_TYPE_F16;
        context_params.type_v = GGML_TYPE_F16;
        g_context = llama_init_from_model(g_model, context_params);
    }
    if (g_context == nullptr) {
        // Recurrent/hybrid architectures that reject multi-sequence unified KV fall back to single-sequence.
        context_params.n_seq_max = 1;
        g_context = llama_init_from_model(g_model, context_params);
    }
    if (g_context == nullptr) throw std::runtime_error("local_model_context_init_failed");
    g_context_n_ctx = target_n_ctx;
    g_context_threads = threads;
}

std::string generate(
    JNIEnv * env,
    const std::string & path,
    const std::vector<std::string> & roles,
    const std::vector<std::string> & contents,
    int32_t max_tokens,
    int32_t max_context_tokens,
    int32_t gpu_layers,
    int32_t cpu_threads,
    const std::string & stream_path,
    bool enable_thinking,
    bool ephemeral,
    jobject token_callback
) {
    if (g_cancelled.load(std::memory_order_relaxed)) throw std::runtime_error("local_inference_cancelled");
    std::lock_guard<std::mutex> model_lock(g_model_mutex);
    ensure_backend();
    ensure_model(path, false, gpu_layers, cpu_threads);
    const double inference_started_ms = static_cast<double>(llama_time_us()) / 1000.0;

    jmethodID on_token_method = nullptr;
    jclass string_class = nullptr;
    jmethodID string_ctor = nullptr;
    jstring utf8_charset = nullptr;
    if (token_callback != nullptr && env != nullptr) {
        jclass callback_class = env->GetObjectClass(token_callback);
        if (callback_class != nullptr) {
            on_token_method = env->GetMethodID(callback_class, "onToken", "(Ljava/lang/String;)V");
            env->DeleteLocalRef(callback_class);
            if (env->ExceptionCheck()) {
                env->ExceptionClear();
                on_token_method = nullptr;
            }
        }
        if (on_token_method != nullptr) {
            string_class = env->FindClass("java/lang/String");
            if (string_class != nullptr) {
                string_ctor = env->GetMethodID(string_class, "<init>", "([BLjava/lang/String;)V");
                utf8_charset = env->NewStringUTF("UTF-8");
            }
            if (string_class == nullptr || string_ctor == nullptr || utf8_charset == nullptr || env->ExceptionCheck()) {
                if (env->ExceptionCheck()) env->ExceptionClear();
                if (utf8_charset != nullptr) { env->DeleteLocalRef(utf8_charset); utf8_charset = nullptr; }
                if (string_class != nullptr) { env->DeleteLocalRef(string_class); string_class = nullptr; }
                string_ctor = nullptr;
                on_token_method = nullptr;
            }
        }
    }
    struct LocalJniGuard {
        JNIEnv * env;
        jclass string_class;
        jstring utf8_charset;
        ~LocalJniGuard() {
            if (env == nullptr) return;
            if (utf8_charset != nullptr) env->DeleteLocalRef(utf8_charset);
            if (string_class != nullptr) env->DeleteLocalRef(string_class);
        }
    } jni_guard{env, string_class, utf8_charset};

    // File fallback streaming channel when direct Binder callback is absent.
    std::ofstream stream;
    if (on_token_method == nullptr && !stream_path.empty()) {
        stream.open(stream_path, std::ios::binary | std::ios::trunc);
    }

    const llama_vocab * vocab = llama_model_get_vocab(g_model);
    const std::string formatted_prompt = apply_chat_template(roles, contents, enable_thinking);
    const std::string pre_opened_think_tag = prompt_pre_opened_think_tag(formatted_prompt);
    const bool prompt_pre_opened_think = !pre_opened_think_tag.empty();
    std::vector<llama_token> prompt_tokens = tokenize(vocab, formatted_prompt);
    if (prompt_tokens.empty()) throw std::runtime_error("local_model_prompt_empty");

    const uint32_t trained_context = static_cast<uint32_t>(std::max(0, llama_model_n_ctx_train(g_model)));
    const uint32_t requested_limit = max_context_tokens > 0
        ? static_cast<uint32_t>(std::max(512, std::min(max_context_tokens, 16384)))
        : 4096U;
    const uint32_t context_limit = trained_context == 0
        ? requested_limit
        : std::min(trained_context, requested_limit);
    constexpr uint64_t kMinOutputHeadroom = 64U;
    constexpr uint64_t kMinEphemeralIsolatedOutput = 128U;
    if (static_cast<uint64_t>(prompt_tokens.size()) + kMinOutputHeadroom > context_limit) {
        throw std::runtime_error("local_model_context_exceeded");
    }
    const int32_t remaining_tokens = static_cast<int32_t>(context_limit - static_cast<uint32_t>(prompt_tokens.size()));
    int32_t effective_max_tokens = std::max(1, std::min(max_tokens, remaining_tokens));

    const uint32_t hardware_threads = std::max(1U, std::thread::hardware_concurrency());
    const int32_t threads = std::max(1, std::min(cpu_threads, static_cast<int32_t>(hardware_threads)));
    const uint64_t prompt_size = static_cast<uint64_t>(prompt_tokens.size());
    const uint64_t min_ephemeral_output = std::min<uint64_t>(
        kMinEphemeralIsolatedOutput,
        static_cast<uint64_t>(effective_max_tokens)
    );

    // Keep the warm context and seq_id = 0 KV cache intact for ephemeral auxiliary calls
    // (title naming / summary) whenever remaining free cells fit at least prompt + 128 output
    // tokens, clamping the ephemeral output cap instead of reallocating or wiping seq_id = 0.
    bool keep_existing_context_for_ephemeral = false;
    if (ephemeral && g_context != nullptr && g_context_threads == threads
        && !g_cached_tokens.empty() && llama_n_seq_max(g_context) >= 2) {
        const uint64_t cached_size = static_cast<uint64_t>(g_cached_tokens.size());
        if (static_cast<uint64_t>(g_context_n_ctx) >= cached_size + prompt_size + min_ephemeral_output) {
            const int32_t isolated_max_output = static_cast<int32_t>(
                static_cast<uint64_t>(g_context_n_ctx) - cached_size - prompt_size
            );
            effective_max_tokens = std::max(1, std::min(effective_max_tokens, isolated_max_output));
            keep_existing_context_for_ephemeral = true;
        }
    }

    const uint64_t required_context = prompt_size + static_cast<uint64_t>(effective_max_tokens);
    if (!keep_existing_context_for_ephemeral) {
        const uint32_t target_n_ctx = bucket_context_size(required_context, context_limit);
        ensure_context_locked(target_n_ctx, threads, hardware_threads);
    }

    // Run ephemeral auxiliary calls on seq_id = 1 whenever the unified KV pool has enough free
    // cells for prompt + min(128, max_tokens), clamping output budget to preserve seq_id = 0.
    llama_memory_t memory = llama_get_memory(g_context);
    bool use_isolated_ephemeral_seq = false;
    if (ephemeral && memory != nullptr && !g_cached_tokens.empty() && llama_n_seq_max(g_context) >= 2) {
        const uint64_t cached_size = static_cast<uint64_t>(g_cached_tokens.size());
        if (static_cast<uint64_t>(g_context_n_ctx) >= cached_size + prompt_size + min_ephemeral_output) {
            const int32_t isolated_max_output = static_cast<int32_t>(
                static_cast<uint64_t>(g_context_n_ctx) - cached_size - prompt_size
            );
            effective_max_tokens = std::max(1, std::min(effective_max_tokens, isolated_max_output));
            use_isolated_ephemeral_seq = true;
        }
    }
    const llama_seq_id active_seq_id = use_isolated_ephemeral_seq ? 1 : 0;

    // Reuse the longest matching KV cache prefix from the previous turn when supported by the
    // model's memory implementation (handles transformer, SWA, and hybrid/Mamba architectures safely).
    size_t common_prefix = 0;
    if (!ephemeral) {
        const size_t max_common = std::min(g_cached_tokens.size(), prompt_tokens.size());
        while (common_prefix < max_common && g_cached_tokens[common_prefix] == prompt_tokens[common_prefix]) {
            ++common_prefix;
        }
        if (common_prefix == prompt_tokens.size() && common_prefix > 0) {
            --common_prefix;
        }
    }

    if (use_isolated_ephemeral_seq) {
        llama_memory_seq_rm(memory, active_seq_id, -1, -1);
        common_prefix = 0;
    } else if (common_prefix > 0 && memory != nullptr) {
        bool trimmed = true;
        if (common_prefix < g_cached_tokens.size()) {
            trimmed = llama_memory_seq_rm(memory, 0, static_cast<llama_pos>(common_prefix), -1);
        }
        if (!trimmed || llama_memory_seq_pos_max(memory, 0) != static_cast<llama_pos>(common_prefix) - 1) {
            llama_memory_clear(memory, true);
            common_prefix = 0;
        }
    } else if (memory != nullptr) {
        llama_memory_clear(memory, true);
        common_prefix = 0;
    }
    g_reused_conversation = !ephemeral && common_prefix > 0;
    g_last_input_tokens = static_cast<int32_t>(prompt_tokens.size() - common_prefix);
    g_last_output_tokens = 0;
    llama_perf_context_reset(g_context);

    std::vector<llama_token> decoded_tokens;
    if (!use_isolated_ephemeral_seq) {
        decoded_tokens.assign(prompt_tokens.begin(), prompt_tokens.begin() + static_cast<std::ptrdiff_t>(common_prefix));
        decoded_tokens.reserve(prompt_tokens.size() + static_cast<size_t>(effective_max_tokens));
    }

    const uint32_t n_batch = std::min<uint32_t>(g_context_n_ctx, 1024U);
    BatchGuard batch_guard(static_cast<int32_t>(n_batch));
    auto decode_tokens_seq = [&](const llama_token * tokens, size_t count, llama_pos start_pos, bool need_last_logits) -> bool {
        batch_guard.batch.n_tokens = static_cast<int32_t>(count);
        for (size_t index = 0; index < count; ++index) {
            batch_guard.batch.token[index] = tokens[index];
            batch_guard.batch.pos[index] = start_pos + static_cast<llama_pos>(index);
            batch_guard.batch.n_seq_id[index] = 1;
            batch_guard.batch.seq_id[index][0] = active_seq_id;
            batch_guard.batch.logits[index] = (need_last_logits && index + 1 == count) ? 1 : 0;
        }
        return llama_decode(g_context, batch_guard.batch) == 0;
    };

    size_t offset = common_prefix;
    llama_pos current_pos = static_cast<llama_pos>(common_prefix);
    try {
        while (offset < prompt_tokens.size()) {
            if (g_cancelled.load(std::memory_order_relaxed)) throw std::runtime_error("local_inference_cancelled");
            const size_t count = std::min<size_t>(n_batch, prompt_tokens.size() - offset);
            const bool is_final_prefill_chunk = (offset + count) >= prompt_tokens.size();
            if (!decode_tokens_seq(prompt_tokens.data() + offset, count, current_pos, is_final_prefill_chunk)) {
                if (g_cancelled.load(std::memory_order_relaxed)) throw std::runtime_error("local_inference_cancelled");
                throw std::runtime_error("local_model_decode_failed");
            }
            if (!use_isolated_ephemeral_seq) {
                decoded_tokens.insert(
                    decoded_tokens.end(),
                    prompt_tokens.begin() + static_cast<std::ptrdiff_t>(offset),
                    prompt_tokens.begin() + static_cast<std::ptrdiff_t>(offset + count)
                );
            }
            offset += count;
            current_pos += static_cast<llama_pos>(count);
        }

        SamplerPtr sampler(llama_sampler_chain_init(llama_sampler_chain_default_params()));
        if (!sampler) throw std::runtime_error("local_model_sampler_init_failed");
        llama_sampler_chain_add(sampler.get(), llama_sampler_init_penalties(64, 1.08F, 0.0F, 0.0F));
        llama_sampler_chain_add(sampler.get(), llama_sampler_init_top_k(40));
        llama_sampler_chain_add(sampler.get(), llama_sampler_init_min_p(0.05F, 1));
        llama_sampler_chain_add(sampler.get(), llama_sampler_init_top_p(0.95F, 1));
        llama_sampler_chain_add(sampler.get(), llama_sampler_init_temp(0.7F));
        llama_sampler_chain_add(sampler.get(), llama_sampler_init_dist(next_sampling_seed()));

        std::string response;
        std::string pending_utf8;
        g_first_token_ms = 0.0;
        g_first_text_ms = 0.0;
        bool in_thinking_block = prompt_pre_opened_think;
        bool saw_any_think_tag = prompt_pre_opened_think;
        bool emitted_pre_opened_tag = false;
        bool awaiting_channel_name = false;
        bool in_non_thought_channel = false;
        std::string channel_name_buf;
        int64_t last_flush_us = 0;
        size_t pending_stream_bytes = 0;
        auto emit_callback_utf8 = [&](const char * data, size_t size) {
            if (on_token_method == nullptr || size == 0) return;
            jstring jpiece = to_jstring_with_cache(env, string_class, string_ctor, utf8_charset, data, size);
            if (jpiece != nullptr) {
                env->CallVoidMethod(token_callback, on_token_method, jpiece);
                if (env->ExceptionCheck()) env->ExceptionClear();
                env->DeleteLocalRef(jpiece);
            }
        };
        const auto has_visible_chars = [](const std::string & s, size_t from) -> bool {
            for (size_t idx = from; idx < s.size(); ++idx) {
                if (static_cast<unsigned char>(s[idx]) > 0x20U) return true;
            }
            return false;
        };
        const std::string trimmed_pre_opened_tag = trim_ascii_ws(pre_opened_think_tag);
        for (int32_t generated = 0; generated < effective_max_tokens; ++generated) {
            if (g_cancelled.load(std::memory_order_relaxed)) throw std::runtime_error("local_inference_cancelled");
            llama_token token = llama_sampler_sample(sampler.get(), g_context, -1);
            if (llama_vocab_is_eog(vocab, token)) break;
            const std::string raw_piece = token_piece(vocab, token);
            const bool is_control = llama_vocab_is_control(vocab, token);
            if (is_control && is_stop_control_piece(raw_piece)) break;
            const std::string piece = (is_control && !is_allowed_control_piece(raw_piece)) ? std::string() : raw_piece;
            const int64_t now_us = llama_time_us();
            const double elapsed_ms = static_cast<double>(now_us) / 1000.0 - inference_started_ms;
            if (g_first_token_ms == 0.0) g_first_token_ms = elapsed_ms;
            const std::string trimmed_piece = trim_ascii_ws(piece);
            // If the chat template pre-opened <think> (e.g. DeepSeek-R1 / QwQ), emit the opening tag
            // before the first generated piece so streaming ThinkingStreamSplitter immediately routes
            // reasoning into KIND_REASONING with zero visible leakage or reset flicker.
            if (prompt_pre_opened_think && !emitted_pre_opened_tag && !piece.empty()) {
                emitted_pre_opened_tag = true;
                if (trimmed_pre_opened_tag.empty() || trimmed_piece.rfind(trimmed_pre_opened_tag, 0) != 0) {
                    response += pre_opened_think_tag;
                    if (on_token_method != nullptr) {
                        emit_callback_utf8(pre_opened_think_tag.data(), pre_opened_think_tag.size());
                    } else if (stream.is_open()) {
                        stream.write(pre_opened_think_tag.data(), static_cast<std::streamsize>(pre_opened_think_tag.size()));
                        stream.flush();
                    }
                }
            }
            const bool starts_open_think = trimmed_piece.rfind("<think>", 0) == 0
                || trimmed_piece.rfind("<|channel>thought", 0) == 0
                || trimmed_piece.rfind("<|thought>", 0) == 0
                || trimmed_piece.rfind("<|thought|>", 0) == 0;
            const bool starts_close_think = trimmed_piece.rfind("</think>", 0) == 0
                || trimmed_piece.rfind("<channel|>", 0) == 0
                || trimmed_piece.rfind("<thought|>", 0) == 0
                || trimmed_piece.rfind("</|thought|>", 0) == 0;
            if (trimmed_piece == "<|channel>") {
                awaiting_channel_name = true;
                in_non_thought_channel = false;
                channel_name_buf.clear();
            } else if (starts_open_think) {
                awaiting_channel_name = false;
                in_non_thought_channel = false;
                channel_name_buf.clear();
                in_thinking_block = true;
                saw_any_think_tag = true;
            } else if (starts_close_think) {
                awaiting_channel_name = false;
                channel_name_buf.clear();
                const bool is_channel_close = trimmed_piece.rfind("<channel|>", 0) == 0;
                if (is_channel_close && in_non_thought_channel) {
                    in_non_thought_channel = false;
                } else {
                    if (!saw_any_think_tag) {
                        // Self-correct TTFT if a pre-opened template closed without matching an opening suffix.
                        g_first_text_ms = 0.0;
                    }
                    saw_any_think_tag = true;
                    in_thinking_block = false;
                }
                if (!in_thinking_block && g_first_text_ms == 0.0) {
                    size_t close_tag_len = 8;
                    if (trimmed_piece.rfind("</|thought|>", 0) == 0) close_tag_len = 12;
                    else if (trimmed_piece.rfind("<channel|>", 0) == 0 || trimmed_piece.rfind("<thought|>", 0) == 0) close_tag_len = 10;
                    if (has_visible_chars(trimmed_piece, close_tag_len)) {
                        g_first_text_ms = elapsed_ms;
                    }
                }
            } else if (awaiting_channel_name) {
                if (!piece.empty()) {
                    channel_name_buf += piece;
                    constexpr const char * kThoughtChannel = "thought";
                    constexpr size_t kThoughtLen = 7;
                    if (channel_name_buf.size() >= kThoughtLen) {
                        const bool is_thought_channel = channel_name_buf.rfind(kThoughtChannel, 0) == 0
                            && (channel_name_buf.size() == kThoughtLen
                                || channel_name_buf[kThoughtLen] == '\n'
                                || channel_name_buf[kThoughtLen] == '\r'
                                || channel_name_buf[kThoughtLen] == ' ');
                        awaiting_channel_name = false;
                        channel_name_buf.clear();
                        if (is_thought_channel) {
                            in_thinking_block = true;
                            saw_any_think_tag = true;
                        } else {
                            in_non_thought_channel = true;
                        }
                    } else if (std::string(kThoughtChannel).rfind(channel_name_buf, 0) != 0) {
                        awaiting_channel_name = false;
                        channel_name_buf.clear();
                        in_non_thought_channel = true;
                    }
                }
            } else if (!in_thinking_block && g_first_text_ms == 0.0 && !piece.empty()) {
                if (has_visible_chars(piece, 0)) {
                    g_first_text_ms = elapsed_ms;
                }
            }
            ++g_last_output_tokens;
            response += piece;
            if (!piece.empty()) {
                if (on_token_method != nullptr) {
                    // Hold incomplete trailing UTF-8 bytes across BPE token boundaries so CJK/emoji never split.
                    pending_utf8 += piece;
                    const size_t valid_len = utf8_complete_prefix_length(pending_utf8);
                    if (valid_len > 0) {
                        emit_callback_utf8(pending_utf8.data(), valid_len);
                        pending_utf8.erase(0, valid_len);
                    }
                } else if (stream.is_open()) {
                    stream.write(piece.data(), static_cast<std::streamsize>(piece.size()));
                    pending_stream_bytes += piece.size();
                    if (generated == 0 || pending_stream_bytes >= 64 || (now_us - last_flush_us) >= 16000) {
                        stream.flush();
                        last_flush_us = now_us;
                        pending_stream_bytes = 0;
                    }
                }
            }
            if (generated + 1 >= effective_max_tokens) break;
            if (!decode_tokens_seq(&token, 1, current_pos, true)) {
                if (g_cancelled.load(std::memory_order_relaxed)) throw std::runtime_error("local_inference_cancelled");
                throw std::runtime_error("local_model_decode_failed");
            }
            ++current_pos;
            if (!use_isolated_ephemeral_seq) {
                decoded_tokens.push_back(token);
            }
        }
        if (on_token_method != nullptr && !pending_utf8.empty()) {
            emit_callback_utf8(pending_utf8.data(), pending_utf8.size());
            pending_utf8.clear();
        }
        if (stream.is_open() && pending_stream_bytes > 0) {
            stream.flush();
        }
        const llama_perf_context_data performance = llama_perf_context(g_context);
        g_prefill_tokens_per_second = performance.t_p_eval_ms > 0
            ? performance.n_p_eval * 1000.0 / performance.t_p_eval_ms : 0.0;
        g_decode_tokens_per_second = performance.t_eval_ms > 0
            ? performance.n_eval * 1000.0 / performance.t_eval_ms : 0.0;
        if (use_isolated_ephemeral_seq) {
            if (memory != nullptr) llama_memory_seq_rm(memory, active_seq_id, -1, -1);
        } else if (ephemeral) {
            g_cached_tokens.clear();
            if (memory != nullptr) llama_memory_clear(memory, true);
        } else {
            g_cached_tokens = std::move(decoded_tokens);
        }
        publish_runtime_metrics_locked();
        return response;
    } catch (...) {
        publish_runtime_metrics_locked();
        if (use_isolated_ephemeral_seq) {
            if (memory != nullptr) llama_memory_seq_rm(memory, active_seq_id, -1, -1);
        } else {
            g_cached_tokens.clear();
            if (memory != nullptr) llama_memory_clear(memory, true);
        }
        throw;
    }
}

std::string json_escape(const std::string & value) {
    std::string result;
    result.reserve(value.size());
    for (char character : value) {
        if (character == '\\' || character == '"') result.push_back('\\');
        if (static_cast<unsigned char>(character) >= 0x20) result.push_back(character);
    }
    return result;
}

std::string runtime_metrics_json() {
    return std::string("{\"activeBackend\":\"") + json_escape(g_active_backend)
        + "\",\"fallbackReason\":\"" + json_escape(g_fallback_reason)
        + "\",\"gpuDevice\":\"" + json_escape(g_gpu_device)
        + "\",\"offloadedLayers\":" + std::to_string(g_offloaded_layers)
        + ",\"cpuThreads\":" + std::to_string(g_cpu_threads)
        + ",\"firstTokenMs\":" + std::to_string(g_first_token_ms)
        + ",\"firstTextMs\":" + std::to_string(g_first_text_ms > 0.0 ? g_first_text_ms : g_first_token_ms)
        + ",\"prefillTokensPerSecond\":" + std::to_string(g_prefill_tokens_per_second)
        + ",\"decodeTokensPerSecond\":" + std::to_string(g_decode_tokens_per_second)
        + ",\"inputTokens\":" + std::to_string(g_last_input_tokens)
        + ",\"outputTokens\":" + std::to_string(g_last_output_tokens)
        + ",\"reusedConversation\":" + (g_reused_conversation ? "true" : "false")
        + ",\"gpuMemoryBytes\":" + std::to_string(g_gpu_free_bytes)
        + ",\"gpuFreeBytes\":" + std::to_string(g_gpu_free_bytes)
        + ",\"gpuTotalBytes\":" + std::to_string(g_gpu_total_bytes) + "}";
}

void publish_runtime_metrics_locked() {
    std::string snapshot = runtime_metrics_json();
    std::lock_guard<std::mutex> metrics_lock(g_metrics_mutex);
    g_metrics_json_snapshot = std::move(snapshot);
}

std::string read_runtime_metrics_snapshot() {
    std::lock_guard<std::mutex> metrics_lock(g_metrics_mutex);
    if (!g_metrics_json_snapshot.empty()) return g_metrics_json_snapshot;
    return "{\"activeBackend\":\"\",\"fallbackReason\":\"\",\"gpuDevice\":\"\",\"offloadedLayers\":0,"
        "\"cpuThreads\":0,\"firstTokenMs\":0.000000,\"firstTextMs\":0.000000,"
        "\"prefillTokensPerSecond\":0.000000,\"decodeTokensPerSecond\":0.000000,"
        "\"inputTokens\":0,\"outputTokens\":0,\"reusedConversation\":false,"
        "\"gpuMemoryBytes\":0,\"gpuFreeBytes\":0,\"gpuTotalBytes\":0}";
}

}  // namespace

extern "C" JNIEXPORT void JNICALL
Java_io_github_yachiyoclaw_model_GgufRunner_nativeLoad(
    JNIEnv * env,
    jclass,
    jstring model_path,
    jstring request_id,
    jboolean eager,
    jint gpu_layers,
    jint cpu_threads
) {
    try {
        const std::string path = from_jstring(env, model_path);
        const std::string request = from_jstring(env, request_id);
        begin_request(request);
        try {
            std::lock_guard<std::mutex> model_lock(g_model_mutex);
            ensure_backend();
            ensure_model(path, eager == JNI_TRUE, std::max(0, static_cast<int32_t>(gpu_layers)),
                std::max(1, static_cast<int32_t>(cpu_threads)));
            end_request();
        } catch (...) {
            end_request();
            throw;
        }
    } catch (const std::exception & error) {
        throw_java(env, error.what());
    } catch (...) {
        throw_java(env, "local_model_load_failed");
    }
}

extern "C" JNIEXPORT jfloat JNICALL
Java_io_github_yachiyoclaw_model_GgufRunner_nativeLoadProgress(JNIEnv *, jclass) {
    return g_load_progress.load(std::memory_order_relaxed);
}

extern "C" JNIEXPORT jint JNICALL
Java_io_github_yachiyoclaw_model_GgufRunner_nativeLayerCount(JNIEnv * env, jclass, jstring model_path) {
    try {
        return gguf_layer_count(from_jstring(env, model_path));
    } catch (const std::exception & error) {
        throw_java(env, error.what());
        return 0;
    }
}

extern "C" JNIEXPORT jboolean JNICALL
Java_io_github_yachiyoclaw_model_GgufRunner_nativeGpuAvailable(JNIEnv *, jclass) {
    return probe_gpu_available_nonblocking() ? JNI_TRUE : JNI_FALSE;
}

extern "C" JNIEXPORT jstring JNICALL
Java_io_github_yachiyoclaw_model_GgufRunner_nativeRuntimeMetrics(JNIEnv * env, jclass) {
    try {
        return to_jstring(env, read_runtime_metrics_snapshot());
    } catch (const std::exception & error) {
        throw_java(env, error.what());
        return nullptr;
    } catch (...) {
        throw_java(env, "local_inference_metrics_failed");
        return nullptr;
    }
}

extern "C" JNIEXPORT jstring JNICALL
Java_io_github_yachiyoclaw_model_GgufRunner_nativeInfer(
    JNIEnv * env,
    jclass,
    jstring model_path,
    jobjectArray roles,
    jobjectArray contents,
    jint max_tokens,
    jint max_context_tokens,
    jstring request_id,
    jint gpu_layers,
    jint cpu_threads,
    jstring stream_path,
    jboolean enable_thinking,
    jboolean ephemeral,
    jobject token_callback
) {
    try {
        std::string path = from_jstring(env, model_path);
        std::string request = from_jstring(env, request_id);
        std::string stream_file = from_jstring(env, stream_path);
        std::vector<std::string> role_values = from_jstring_array(env, roles);
        std::vector<std::string> content_values = from_jstring_array(env, contents);
        if (role_values.empty() || role_values.size() != content_values.size()) {
            throw std::runtime_error("local_model_messages_invalid");
        }
        begin_request(request);
        try {
            std::string result = generate(env, path, role_values, content_values,
                std::max(1, static_cast<int32_t>(max_tokens)),
                static_cast<int32_t>(max_context_tokens),
                std::max(0, static_cast<int32_t>(gpu_layers)),
                std::max(1, static_cast<int32_t>(cpu_threads)),
                stream_file,
                enable_thinking == JNI_TRUE,
                ephemeral == JNI_TRUE,
                token_callback);
            end_request();
            return to_jstring(env, result);
        } catch (...) {
            end_request();
            throw;
        }
    } catch (const std::exception & error) {
        throw_java(env, error.what());
        return nullptr;
    } catch (...) {
        throw_java(env, "local_inference_failed");
        return nullptr;
    }
}

extern "C" JNIEXPORT void JNICALL
Java_io_github_yachiyoclaw_model_GgufRunner_nativeCancel(JNIEnv * env, jclass, jstring request_id) {
    try {
        std::string requested = from_jstring(env, request_id);
        std::lock_guard<std::mutex> lock(g_request_mutex);
        if (!requested.empty()) {
            if (std::find(g_recent_cancelled_ids.begin(), g_recent_cancelled_ids.end(), requested)
                == g_recent_cancelled_ids.end()) {
                if (g_recent_cancelled_ids.size() >= 32U) g_recent_cancelled_ids.erase(g_recent_cancelled_ids.begin());
                g_recent_cancelled_ids.push_back(requested);
            }
        }
        if (requested.empty() || requested == g_request_id) g_cancelled.store(true, std::memory_order_relaxed);
    } catch (...) {
        throw_java(env, "local_inference_cancel_failed");
    }
}

extern "C" JNIEXPORT void JNICALL
Java_io_github_yachiyoclaw_model_GgufRunner_nativeUnload(JNIEnv *, jclass) {
    std::lock_guard<std::mutex> lock(g_model_mutex);
    free_context_locked();
    if (g_model != nullptr) llama_model_free(g_model);
    g_model = nullptr;
    g_model_path.clear();
    g_active_backend.clear();
    g_fallback_reason.clear();
    g_gpu_device.clear();
    g_model_eager = false;
    g_configured_gpu_layers = 0;
    g_offloaded_layers = 0;
    g_cpu_threads = 0;
    g_first_token_ms = 0.0;
    g_first_text_ms = 0.0;
    g_prefill_tokens_per_second = 0.0;
    g_decode_tokens_per_second = 0.0;
    g_last_input_tokens = 0;
    g_last_output_tokens = 0;
    g_reused_conversation = false;
    g_gpu_free_bytes = 0;
    g_gpu_total_bytes = 0;
    g_load_progress.store(0.0F, std::memory_order_relaxed);
    publish_runtime_metrics_locked();
}
