# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# Preserve native JNI entry points across all classes.
-keepclasseswithmembernames class * {
    native <methods>;
}

# Capacitor plugins and @PluginMethod / @PermissionCallback / @ActivityCallback entry points are discovered via reflection.
-keep @com.getcapacitor.annotation.CapacitorPlugin class * {
    public <init>(...);
    @com.getcapacitor.PluginMethod <methods>;
    @com.getcapacitor.annotation.PermissionCallback <methods>;
    @com.getcapacitor.annotation.ActivityCallback <methods>;
}
-keepclassmembers class * extends com.getcapacitor.Plugin {
    @com.getcapacitor.PluginMethod <methods>;
    @com.getcapacitor.annotation.PermissionCallback <methods>;
    @com.getcapacitor.annotation.ActivityCallback <methods>;
}

# Local model JNI runner and native token callback.
# (LocalInferenceService is retained via AndroidManifest.xml; LiteRtLmRunner/MediaPipeTextEmbeddingRunner
# have no native or reflection entry points.)
-keep class io.github.yachiyoclaw.model.GgufRunner {
    *;
}
-keep interface io.github.yachiyoclaw.model.GgufRunner$TokenCallback {
    public void onToken(java.lang.String);
}
-keep class * implements io.github.yachiyoclaw.model.GgufRunner$TokenCallback {
    public void onToken(java.lang.String);
}

# Preserve WebView JavaScript interfaces across R8 shrinking.
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

# Preserve WorkManager workers and Room generated implementations instantiated via reflection.
-keep class * extends androidx.work.ListenableWorker {
    public <init>(android.content.Context, androidx.work.WorkerParameters);
}
-keep class * extends androidx.room.RoomDatabase {
    *;
}
-keep class * extends androidx.room.RoomDatabase_Impl {
    *;
}

# Rust Core JNI bridge and host callbacks.
# (YachiyoRustCorePlugin, YachiyoLiquidGlassPlugin, and YachiyoLiveIslandPlugin are all
# preserved via the @CapacitorPlugin rules above without keeping non-reflection package helpers.)
-keep class io.github.yachiyoclaw.rustcore.RustCoreNative {
    *;
}
-keep interface io.github.yachiyoclaw.rustcore.RustHostBridge {
    *;
}
-keep class * implements io.github.yachiyoclaw.rustcore.RustHostBridge {
    *;
}

# Capacitor bridge, Shizuku binder interfaces, and networking/archive runtime libraries.
-keep class com.getcapacitor.** {
    *;
}
-keep class rikka.shizuku.** {
    *;
}
-dontwarn rikka.shizuku.**
-keep class moe.shizuku.** {
    *;
}
-dontwarn moe.shizuku.**
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn org.apache.commons.compress.**
-dontwarn javax.annotation.**
-dontwarn org.conscrypt.**
-dontwarn org.openjsse.**
-dontwarn org.bouncycastle.**
-dontwarn org.codehaus.mojo.animal_sniffer.**

# LiteRT-LM, MediaPipe Tasks, and Sherpa-ONNX JNI bridges and callbacks.
-keep class com.google.ai.edge.litertlm.** {
    *;
}
-dontwarn com.google.ai.edge.litertlm.**
-keep class com.google.mediapipe.** {
    *;
}
-keepclassmembers class * extends com.google.protobuf.GeneratedMessageLite {
    <fields>;
}
-dontwarn com.google.mediapipe.**
-keep class com.k2fsa.sherpa.onnx.** {
    *;
}
-dontwarn com.k2fsa.sherpa.onnx.**
