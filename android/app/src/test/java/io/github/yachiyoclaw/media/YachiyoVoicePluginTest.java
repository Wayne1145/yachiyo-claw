package io.github.yachiyoclaw.media;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;

import android.speech.SpeechRecognizer;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import java.lang.reflect.Method;
import java.util.Locale;
import org.junit.Test;

public class YachiyoVoicePluginTest {
    @Test
    public void resolvesRequestedTtsLocaleInsteadOfHardcodingChinese() {
        assertEquals(Locale.US, YachiyoVoicePlugin.resolveTtsLocale("en-US"));
        assertEquals(Locale.JAPAN, YachiyoVoicePlugin.resolveTtsLocale("ja_JP"));
        assertEquals(Locale.getDefault(), YachiyoVoicePlugin.resolveTtsLocale(""));
    }

    @Test
    public void mapsClientErrorToStableCodeAndActionableMessage() {
        assertEquals("speech_client_error", YachiyoVoicePlugin.speechErrorCode(SpeechRecognizer.ERROR_CLIENT));
        assertEquals("语音识别被系统中断，请重试。", YachiyoVoicePlugin.speechErrorMessage(SpeechRecognizer.ERROR_CLIENT));
    }

    @Test
    public void mapsMissingLanguageModel() {
        assertEquals("speech_language_unavailable", YachiyoVoicePlugin.speechErrorCode(13));
        assertEquals("所选语言的离线识别模型尚未下载。", YachiyoVoicePlugin.speechErrorMessage(13));
    }

    @Test
    public void exposesOnDemandOfflineAsrPluginMethods() throws NoSuchMethodException {
        Method statusMethod = YachiyoVoicePlugin.class.getMethod("getOfflineAsrStatus", PluginCall.class);
        Method installMethod = YachiyoVoicePlugin.class.getMethod("installOfflineAsrModel", PluginCall.class);
        Method recognitionMethod = YachiyoVoicePlugin.class.getMethod("getRecognitionStatus", PluginCall.class);

        assertNotNull(statusMethod.getAnnotation(PluginMethod.class));
        assertNotNull(installMethod.getAnnotation(PluginMethod.class));
        assertNotNull(recognitionMethod.getAnnotation(PluginMethod.class));
    }
}
