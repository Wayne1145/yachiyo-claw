package io.github.yachiyoclaw.model

import org.json.JSONArray
import org.json.JSONObject

/**
 * Pure-JVM message formatter for llama.cpp GGUF inference.
 * Serializes structured tool calls/results into text protocol blocks and merges consecutive
 * system turns so multi-step GGUF tool loops never silently drop tool history.
 */
internal object GgufPromptFormatter {
  private const val MAX_TOOL_RESPONSE_CHARS = 8_192

  data class FormattedPrompt(
    val roles: Array<String>,
    val contents: Array<String>,
  )

  @JvmStatic
  fun formatMessages(messages: JSONArray): FormattedPrompt {
    val roles = mutableListOf<String>()
    val contents = mutableListOf<String>()
    for (index in 0 until messages.length()) {
      val message = messages.optJSONObject(index) ?: continue
      val content = serializeMessageContent(message).trim()
      if (content.isBlank()) continue
      val role = normalizeRole(message.optString("role"))
      // Merge consecutive system messages into one initial system turn for strict chat templates.
      if (role == "system" && roles.isNotEmpty() && roles.last() == "system") {
        contents[contents.lastIndex] = "${contents.last()}\n\n$content"
      } else {
        roles += role
        contents += content
      }
    }
    return FormattedPrompt(roles.toTypedArray(), contents.toTypedArray())
  }

  @JvmStatic
  fun normalizeRole(role: String): String =
    when (role.trim().lowercase()) {
      "assistant", "model" -> "assistant"
      "system" -> "system"
      // Map tool outputs to "user" so every llama.cpp built-in template (Gemma/Mistral/DeepSeek/ChatML)
      // reliably includes <tool_response> blocks instead of dropping or mislabeling "tool" turns.
      "tool" -> "user"
      else -> "user"
    }

  @JvmStatic
  fun serializeMessageContent(message: JSONObject): String {
    val content = message.opt("content")
    if (content is String) return content
    if (content !is JSONArray) return content?.toString().orEmpty()
    val parts = mutableListOf<String>()
    for (index in 0 until content.length()) {
      val part = content.optJSONObject(index) ?: continue
      when (part.optString("type")) {
        "text" -> {
          val text = part.optString("text")
          if (text.isNotBlank()) parts += text
        }
        "tool-call" -> {
          val name = part.optString("name").trim()
          if (name.isNotEmpty()) {
            val args = part.opt("arguments")
            val payload = JSONObject()
              .put("name", name)
              .put("arguments", if (args == null || args === JSONObject.NULL) JSONObject() else args)
            parts += "<tool_call>$payload</tool_call>"
          }
        }
        "tool-response" -> {
          val name = part.optString("name").trim()
          val raw = formatToolResponseBody(part.opt("response"))
          val bounded = if (raw.length <= MAX_TOOL_RESPONSE_CHARS) {
            raw
          } else {
            raw.substring(0, MAX_TOOL_RESPONSE_CHARS) + "...[truncated]"
          }
          parts += if (name.isNotEmpty()) {
            "<tool_response name=\"$name\">$bounded</tool_response>"
          } else {
            "<tool_response>$bounded</tool_response>"
          }
        }
      }
    }
    return parts.joinToString("\n")
  }

  private fun formatToolResponseBody(response: Any?): String {
    if (response == null || response === JSONObject.NULL) return "null"
    if (response is String) return response
    if (response is JSONObject) {
      // Unwrap persisted AI SDK envelopes if they ever arrive directly.
      if (response.length() == 2 && response.has("type") && response.has("value")) {
        when (response.optString("type")) {
          "json", "text" -> return formatToolResponseBody(response.opt("value"))
          "error-text" -> return JSONObject().put("error", response.opt("value")).toString()
        }
      }
      return response.toString()
    }
    return response.toString()
  }
}
