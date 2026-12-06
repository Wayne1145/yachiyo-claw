cmake_minimum_required(VERSION 3.22.1)
project(yachiyo_llama LANGUAGES C CXX)

# Always compile llama.cpp/ggml kernels with -O3 -DNDEBUG even in Android debug builds.
# -O0 slows local inference by 15-30x and bloats libyachiyo_llama.so with ~70 MB of debug info.
set(CMAKE_C_FLAGS_DEBUG "-O3 -DNDEBUG")
set(CMAKE_CXX_FLAGS_DEBUG "-O3 -DNDEBUG")
set(CMAKE_C_FLAGS_DEBUG "-O3 -DNDEBUG" CACHE STRING "" FORCE)
set(CMAKE_CXX_FLAGS_DEBUG "-O3 -DNDEBUG" CACHE STRING "" FORCE)

set(BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)
set(LLAMA_BUILD_COMMON OFF CACHE BOOL "" FORCE)
set(LLAMA_BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)
set(LLAMA_BUILD_TESTS OFF CACHE BOOL "" FORCE)
set(LLAMA_BUILD_TOOLS OFF CACHE BOOL "" FORCE)
set(LLAMA_BUILD_SERVER OFF CACHE BOOL "" FORCE)
set(GGML_NATIVE OFF CACHE BOOL "" FORCE)
set(GGML_OPENMP OFF CACHE BOOL "" FORCE)
set(GGML_BACKEND_DL OFF CACHE BOOL "" FORCE)
set(GGML_VULKAN ON CACHE BOOL "" FORCE)
set(GGML_BUILD_TESTS OFF CACHE BOOL "" FORCE)
set(GGML_BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)

# minSdkVersion is 30 (Android 11+); enable ARMv8.2 FP16 + SDOT/UDOT NEON instructions on arm64-v8a
# for 3-5x faster CPU matmul fallback on Snapdragon / Dimensity / Exynos / Tensor devices.
if(ANDROID AND ANDROID_ABI STREQUAL "arm64-v8a")
    set(GGML_CPU_ARM_ARCH "armv8.2-a+fp16+dotprod" CACHE STRING "" FORCE)
endif()

get_filename_component(_yachiyo_workspace_root "${CMAKE_CURRENT_SOURCE_DIR}/../../../../.." ABSOLUTE)
set(_yachiyo_vulkan_headers "${_yachiyo_workspace_root}/.tools/vulkan-headers/include")
if(NOT EXISTS "${_yachiyo_vulkan_headers}/vulkan/vulkan.hpp")
    message(FATAL_ERROR "Workspace Vulkan-Headers are missing; run scripts/bootstrap-toolchain.ps1")
endif()
set(Vulkan_INCLUDE_DIR "${_yachiyo_vulkan_headers}" CACHE PATH "" FORCE)

# The NDK glslc intentionally exposes a conservative Android shader feature set.
# Keep the portable Vulkan kernels enabled and skip optional variants it cannot compile.
if(ANDROID)
    set(GGML_VULKAN_COOPMAT_GLSLC_SUPPORT OFF CACHE BOOL "" FORCE)
    set(GGML_VULKAN_COOPMAT2_GLSLC_SUPPORT OFF CACHE BOOL "" FORCE)
    set(GGML_VULKAN_COOPMAT2_DECODE_VECTOR_GLSLC_SUPPORT OFF CACHE BOOL "" FORCE)
    set(GGML_VULKAN_INTEGER_DOT_GLSLC_SUPPORT OFF CACHE BOOL "" FORCE)
    set(GGML_VULKAN_BFLOAT16_GLSLC_SUPPORT OFF CACHE BOOL "" FORCE)
    set(GGML_VULKAN_FLOAT_E2M1_GLSLC_SUPPORT OFF CACHE BOOL "" FORCE)
    set(GGML_VULKAN_FLOAT_E4M3_GLSLC_SUPPORT OFF CACHE BOOL "" FORCE)
endif()

set(_yachiyo_spirv_headers
    "${CMAKE_ANDROID_NDK}/sources/third_party/shaderc/third_party/spirv-tools/external/spirv-headers/include")
if(NOT EXISTS "${_yachiyo_spirv_headers}/spirv/unified1/spirv.hpp")
    message(FATAL_ERROR "The pinned Android NDK does not contain SPIR-V Headers")
endif()
set(SPIRV-Headers_DIR "${CMAKE_CURRENT_SOURCE_DIR}/cmake/spirv-headers")
include_directories(SYSTEM "${_yachiyo_spirv_headers}")
if(CMAKE_HOST_WIN32)
    set(_yachiyo_glslc "${CMAKE_ANDROID_NDK}/shader-tools/windows-x86_64/glslc.exe")
    set(GGML_VULKAN_SHADERS_GEN_TOOLCHAIN
        "${CMAKE_CURRENT_SOURCE_DIR}/cmake/windows-host-toolchain.cmake" CACHE FILEPATH "" FORCE)
elseif(CMAKE_HOST_APPLE)
    set(_yachiyo_glslc "${CMAKE_ANDROID_NDK}/shader-tools/darwin-x86_64/glslc")
else()
    set(_yachiyo_glslc "${CMAKE_ANDROID_NDK}/shader-tools/linux-x86_64/glslc")
endif()
if(EXISTS "${_yachiyo_glslc}")
    set(Vulkan_GLSLC_EXECUTABLE "${_yachiyo_glslc}" CACHE FILEPATH "" FORCE)
endif()

add_subdirectory(third_party/llama.cpp llama.cpp-build EXCLUDE_FROM_ALL)

add_library(yachiyo_llama SHARED yachiyo_llama_jni.cpp)
target_compile_features(yachiyo_llama PRIVATE cxx_std_17)
target_compile_options(yachiyo_llama PRIVATE -O3 -Wall -Wextra -Werror=return-type)
target_link_libraries(yachiyo_llama PRIVATE llama android log)
