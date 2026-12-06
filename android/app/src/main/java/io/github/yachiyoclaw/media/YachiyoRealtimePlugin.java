package io.github.yachiyoclaw.media;

import android.Manifest;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioFocusRequest;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.AudioTrack;
import android.media.MediaRecorder;
import android.media.audiofx.AcousticEchoCanceler;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.util.ArrayDeque;
import java.util.Arrays;
import java.util.concurrent.Executors;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import org.json.JSONObject;

/** Authenticated WSS + native PCM. Long-lived keys are never put in a URL or WebView subprotocol. */
@CapacitorPlugin(name = "YachiyoRealtime", permissions = @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO }))
public final class YachiyoRealtimePlugin extends Plugin {
    private static final int MUTED_SILENCE_TAIL_PACKETS = 50; // ~1s tail at 20ms/packet so server VAD finishes turn cleanly.
    private static final int MAX_RMS_QUEUE_SIZE = 128;
    private static final long RMS_POLL_INTERVAL_MS = 33L;

    private static final class RmsFrame {
        final long startFrame;
        final long endFrame;
        final double level;

        RmsFrame(long startFrame, long endFrame, double level) {
            this.startFrame = startFrame;
            this.endFrame = endFrame;
            this.level = level;
        }
    }

    private final OkHttpClient client = new OkHttpClient.Builder().connectTimeout(15, TimeUnit.SECONDS).readTimeout(0, TimeUnit.MILLISECONDS).pingInterval(20, TimeUnit.SECONDS).followRedirects(false).followSslRedirects(false).build();
    private final ExecutorService playback = Executors.newSingleThreadExecutor();
    private final Handler main = new Handler(Looper.getMainLooper());
    private final AtomicInteger queuedAudio = new AtomicInteger();
    private final ArrayDeque<RmsFrame> rmsQueue = new ArrayDeque<>();
    private volatile WebSocket socket;
    private volatile AudioRecord recorder;
    private volatile AudioTrack track;
    private volatile boolean listening;
    private volatile boolean muted;
    private volatile boolean microphoneMuted;
    private volatile int generation;
    private volatile int playbackGeneration;
    private volatile String connectionId = "";
    private PluginCall pendingConnect;
    private int inputRate = 24000;
    private int outputRate = 24000;
    private volatile long framesWritten;
    private volatile boolean playbackSpeaking;
    private volatile boolean rmsPolling;
    private volatile String audioItem = "";
    private volatile long itemStartFrames;
    private AcousticEchoCanceler echo;
    private AudioManager audioManager;
    private AudioFocusRequest audioFocusRequest;
    private int previousAudioMode;
    private boolean previousSpeakerphone;

    @PluginMethod public void connect(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) { requestPermissionForAlias("microphone", call, "permissionResult"); return; }
        connectAuthorized(call);
    }

    @PermissionCallback private void permissionResult(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) call.reject("realtime_microphone_permission_denied");
        else connectAuthorized(call);
    }

    private synchronized void connectAuthorized(PluginCall call) {
        String endpoint = call.getString("endpoint", "");
        String key = call.getString("apiKey", "");
        String id = call.getString("connectionId", "");
        JSObject update = call.getObject("sessionUpdate");
        try {
            java.net.URI uri = new java.net.URI(endpoint);
            if (!"wss".equals(uri.getScheme()) || uri.getHost() == null || uri.getUserInfo() != null || uri.getFragment() != null || key.isBlank() || id.isBlank() || update == null) { call.reject("realtime_configuration_invalid"); return; }
        } catch (Exception error) { call.reject("realtime_configuration_invalid"); return; }
        disconnectInternal();
        connectionId = id;
        inputRate = call.getInt("inputRate", 24000);
        outputRate = call.getInt("outputRate", 24000);
        if ((inputRate != 16000 && inputRate != 24000) || outputRate != 24000) { call.reject("realtime_sample_rate_unsupported"); return; }
        int active = generation;
        pendingConnect = call;
        Request.Builder request = new Request.Builder().url(endpoint).header("Authorization", "Bearer " + key);
        if (call.getBoolean("betaHeader", false)) request.header("OpenAI-Beta", "realtime=v1");
        muted = call.getBoolean("muted", false);
        microphoneMuted = call.getBoolean("microphoneMuted", false);
        socket = client.newWebSocket(request.build(), new WebSocketListener() {
            private boolean opened;
            @Override public void onOpen(WebSocket ws, Response response) {
                PluginCall toResolve;
                synchronized (YachiyoRealtimePlugin.this) {
                    if (active != generation) { ws.cancel(); return; }
                    opened = true;
                    toResolve = pendingConnect;
                    pendingConnect = null;
                }
                ws.send(update.toString());
                if (toResolve != null) toResolve.resolve(new JSObject().put("connected", true));
            }
            @Override public void onMessage(WebSocket ws, String text) {
                if (active != generation) return;
                try {
                    if (text.length() > 2 * 1024 * 1024) throw new IllegalStateException("event_too_large");
                    JSONObject event = new JSONObject(text);
                    String type = event.optString("type");
                    if ("response.audio.delta".equals(type) || "response.output_audio.delta".equals(type)) {
                        String item = event.optString("item_id");
                        playAudio(event.optString("delta"), item, active);
                        return;
                    }
                    if ("input_audio_buffer.speech_started".equals(type)) {
                        AudioTrack output = track;
                        if (output != null && !audioItem.isEmpty()) {
                            long heard = Integer.toUnsignedLong(output.getPlaybackHeadPosition());
                            if (heard < framesWritten) ws.send(new JSONObject().put("type", "conversation.item.truncate").put("item_id", audioItem).put("content_index", 0).put("audio_end_ms", Math.max(0, heard - itemStartFrames) * 1000 / outputRate).toString());
                        }
                        interruptPlayback();
                    }
                    notifyListeners("realtimeEvent", new JSObject().put("connectionId", id).put("event", new JSObject(text)));
                } catch (Exception error) { emitState("error", "realtime_event_invalid"); }
            }
            @Override public void onFailure(WebSocket ws, Throwable error, Response response) {
                PluginCall toReject = null;
                String message = "realtime_connection_failed" + (response == null ? "" : ": HTTP " + response.code());
                synchronized (YachiyoRealtimePlugin.this) {
                    if (active != generation) return;
                    if (!opened && pendingConnect != null) {
                        toReject = pendingConnect;
                        pendingConnect = null;
                    }
                }
                if (toReject != null) toReject.reject(message);
                emitState("error", message);
                disconnectInternal();
            }
            @Override public void onClosed(WebSocket ws, int code, String reason) {
                if (active != generation) return;
                emitState("disconnected", "");
                disconnectInternal();
            }
        });
    }

    @PluginMethod public synchronized void startMicrophone(PluginCall call) {
        if (!matches(call) || socket == null) { call.reject("realtime_not_connected"); return; }
        if (listening) { call.resolve(); return; }
        if (getPermissionState("microphone") != PermissionState.GRANTED) { call.reject("realtime_microphone_permission_denied"); return; }
        try {
            int minimum = AudioRecord.getMinBufferSize(inputRate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
            if (minimum <= 0) throw new IllegalStateException();
            recorder = new AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, inputRate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, Math.max(minimum * 2, inputRate / 5));
            if (recorder.getState() != AudioRecord.STATE_INITIALIZED) throw new IllegalStateException();
            audioManager = (AudioManager) getContext().getSystemService(android.content.Context.AUDIO_SERVICE);
            if (audioManager != null) {
                previousAudioMode = audioManager.getMode();
                previousSpeakerphone = audioManager.isSpeakerphoneOn();
                AudioAttributes focusAttrs = new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build();
                audioFocusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                    .setAudioAttributes(focusAttrs)
                    .setWillPauseWhenDucked(false)
                    .build();
                audioManager.requestAudioFocus(audioFocusRequest);
                audioManager.setMode(AudioManager.MODE_IN_COMMUNICATION);
                boolean externalOutput = false;
                for (AudioDeviceInfo device : audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
                    int type = device.getType();
                    if (
                        type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES ||
                        type == AudioDeviceInfo.TYPE_WIRED_HEADSET ||
                        type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP ||
                        type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO ||
                        type == AudioDeviceInfo.TYPE_USB_HEADSET ||
                        type == AudioDeviceInfo.TYPE_USB_DEVICE ||
                        type == AudioDeviceInfo.TYPE_HEARING_AID ||
                        (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                            (type == AudioDeviceInfo.TYPE_BLE_HEADSET || type == AudioDeviceInfo.TYPE_BLE_SPEAKER))
                    ) {
                        externalOutput = true;
                        break;
                    }
                }
                if (!externalOutput) audioManager.setSpeakerphoneOn(true);
            }
            if (AcousticEchoCanceler.isAvailable()) { echo = AcousticEchoCanceler.create(recorder.getAudioSessionId()); if (echo != null) echo.setEnabled(true); }
            recorder.startRecording();
            listening = true;
            int active = generation;
            AudioRecord owned = recorder;
            new Thread(() -> {
                byte[] buffer = new byte[inputRate / 25]; // 20 ms mono PCM16.
                long lastLevelAt = 0;
                int mutedSilentPackets = 0;
                try {
                    while (listening && active == generation) {
                        int n = owned.read(buffer, 0, buffer.length);
                        if (n <= 0) throw new IllegalStateException();
                        if (microphoneMuted) {
                            // Never upload captured samples while muted; send only a brief ~1s silence tail then stop uploading.
                            if (mutedSilentPackets < MUTED_SILENCE_TAIL_PACKETS) {
                                Arrays.fill(buffer, 0, n, (byte) 0);
                                mutedSilentPackets++;
                                WebSocket ws = socket;
                                if (ws == null || ws.queueSize() > 1024 * 1024) throw new IllegalStateException();
                                ws.send(new JSONObject().put("type", "input_audio_buffer.append").put("audio", Base64.encodeToString(Arrays.copyOf(buffer, n), Base64.NO_WRAP)).toString());
                            }
                            continue;
                        }
                        mutedSilentPackets = 0;
                        long now = android.os.SystemClock.elapsedRealtime();
                        if (now - lastLevelAt >= 100) {
                            double squares = 0;
                            for (int i = 0; i + 1 < n; i += 2) {
                                double sample = (short) ((buffer[i] & 255) | (buffer[i + 1] << 8)) / 32768.0;
                                squares += sample * sample;
                            }
                            double rms = Math.sqrt(squares / Math.max(1, n / 2));
                            double level = Math.max(0, Math.min(1, (20 * Math.log10(Math.max(rms, 0.000001)) + 60) / 60));
                            notifyListeners("realtimeLevel", new JSObject().put("connectionId", connectionId).put("level", level));
                            lastLevelAt = now;
                        }
                        WebSocket ws = socket;
                        if (ws == null || ws.queueSize() > 1024 * 1024) throw new IllegalStateException();
                        ws.send(new JSONObject().put("type", "input_audio_buffer.append").put("audio", Base64.encodeToString(Arrays.copyOf(buffer, n), Base64.NO_WRAP)).toString());
                    }
                } catch (Exception error) {
                    if (active == generation) { emitState("error", "realtime_audio_input_failed"); disconnectInternal(); }
                }
            }, "yachiyo-realtime-mic").start();
            call.resolve();
        } catch (RuntimeException error) { disconnectInternal(); call.reject("realtime_microphone_unavailable"); }
    }

    @PluginMethod public void sendEvent(PluginCall call) {
        JSObject event = call.getObject("event");
        WebSocket ws = socket;
        if (!matches(call) || ws == null || ws.queueSize() > 2 * 1024 * 1024 || event == null || event.toString().length() > 2 * 1024 * 1024 || !ws.send(event.toString())) { call.reject("realtime_send_failed"); return; }
        call.resolve();
    }

    @PluginMethod public void setMuted(PluginCall call) { if (matches(call)) { muted = call.getBoolean("muted", false); if (muted) interruptPlayback(); } call.resolve(); }
    @PluginMethod public void setMicrophoneMuted(PluginCall call) {
        if (matches(call)) {
            microphoneMuted = call.getBoolean("muted", false);
            if (microphoneMuted) {
                WebSocket ws = socket;
                if (ws != null) ws.send("{\"type\":\"input_audio_buffer.clear\"}");
                notifyListeners("realtimeLevel", new JSObject().put("connectionId", connectionId).put("level", 0));
            }
        }
        call.resolve();
    }
    @PluginMethod public void disconnect(PluginCall call) { if (matches(call)) disconnectInternal(); call.resolve(); }
    @PluginMethod public void interrupt(PluginCall call) { if (matches(call)) interruptPlayback(); call.resolve(); }
    private boolean matches(PluginCall call) { return connectionId.equals(call.getString("connectionId", "")); }

    private void playAudio(String encoded, String item, int active) {
        if (muted || encoded.isEmpty()) return;
        byte[] pcm = Base64.decode(encoded, Base64.DEFAULT);
        if (pcm.length % 2 != 0) { emitState("error", "realtime_audio_format_invalid"); return; }
        if (queuedAudio.addAndGet(pcm.length) > 1024 * 1024) { queuedAudio.addAndGet(-pcm.length); emitState("error", "realtime_audio_buffer_full"); disconnectInternal(); return; }
        int epoch = playbackGeneration;
        playback.execute(() -> {
            try {
                if (muted || active != generation || epoch != playbackGeneration) return;
                if (track == null) {
                    int size = Math.max(AudioTrack.getMinBufferSize(outputRate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT), outputRate / 2);
                    track = new AudioTrack.Builder().setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()).setAudioFormat(new AudioFormat.Builder().setSampleRate(outputRate).setEncoding(AudioFormat.ENCODING_PCM_16BIT).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build()).setBufferSizeInBytes(size).setTransferMode(AudioTrack.MODE_STREAM).build();
                    framesWritten = 0;
                    synchronized (rmsQueue) { rmsQueue.clear(); }
                    track.play();
                }
                // Record item start offset on the playback thread so conversation.item.truncate audio_end_ms stays exact.
                if (item != null && !item.isEmpty() && !item.equals(audioItem)) {
                    audioItem = item;
                    itemStartFrames = framesWritten;
                }
                int chunkLimit = Math.max(960, (outputRate * 2) / 25); // ~40 ms mono PCM16 per RMS frame.
                int offset = 0;
                while (offset < pcm.length && active == generation && epoch == playbackGeneration) {
                    int remaining = pcm.length - offset;
                    int toWrite = Math.min(remaining, chunkLimit);
                    if ((toWrite & 1) != 0 && toWrite > 1) toWrite -= 1;
                    int written = track.write(pcm, offset, toWrite, AudioTrack.WRITE_BLOCKING);
                    if (written <= 0) throw new IllegalStateException();
                    long chunkStart = framesWritten;
                    long chunkEnd = chunkStart + (written / 2);
                    double chunkLevel = computePcm16Level(pcm, offset, written);
                    synchronized (rmsQueue) {
                        while (rmsQueue.size() >= MAX_RMS_QUEUE_SIZE) rmsQueue.pollFirst();
                        rmsQueue.addLast(new RmsFrame(chunkStart, chunkEnd, chunkLevel));
                    }
                    offset += written;
                    framesWritten = chunkEnd;
                    if (!playbackSpeaking) { playbackSpeaking = true; emitState("speaking", ""); }
                    startPlaybackPoller(active, epoch);
                }
            } catch (RuntimeException error) { if (active == generation) emitState("error", "realtime_audio_output_failed"); }
            finally { queuedAudio.addAndGet(-pcm.length); }
        });
    }

    private void startPlaybackPoller(int active, int epoch) {
        if (rmsPolling) return;
        rmsPolling = true;
        main.post(() -> pollPlaybackHead(active, epoch));
    }

    private void pollPlaybackHead(int active, int epoch) {
        AudioTrack current = track;
        if (active != generation || epoch != playbackGeneration || current == null) {
            rmsPolling = false;
            return;
        }
        try {
            long head = Integer.toUnsignedLong(current.getPlaybackHeadPosition());
            long target = framesWritten;
            double level = 0;
            synchronized (rmsQueue) {
                while (!rmsQueue.isEmpty() && rmsQueue.peekFirst().endFrame <= head) {
                    rmsQueue.pollFirst();
                }
                RmsFrame front = rmsQueue.peekFirst();
                if (front != null && front.startFrame <= head) {
                    level = front.level;
                } else if (front != null && head == 0 && front.startFrame == 0) {
                    level = front.level;
                }
            }
            if (current.getPlayState() != AudioTrack.PLAYSTATE_PLAYING || (queuedAudio.get() <= 0 && head >= target)) {
                rmsPolling = false;
                playbackSpeaking = false;
                synchronized (rmsQueue) { rmsQueue.clear(); }
                emitOutputLevel(connectionId, 0);
                emitState("silent", "");
                return;
            }
            emitOutputLevel(connectionId, level);
            main.postDelayed(() -> pollPlaybackHead(active, epoch), RMS_POLL_INTERVAL_MS);
        } catch (RuntimeException ignored) {
            rmsPolling = false;
        }
    }

    private void interruptPlayback() {
        playbackGeneration++;
        rmsPolling = false;
        synchronized (rmsQueue) { rmsQueue.clear(); }
        String interruptedConnection = connectionId;
        playback.execute(() -> {
            AudioTrack previous = track;
            track = null;
            if (previous != null) { try { previous.pause(); previous.flush(); previous.release(); } catch (RuntimeException ignored) {} }
            playbackSpeaking = false;
            framesWritten = 0;
            audioItem = "";
            itemStartFrames = 0;
            synchronized (rmsQueue) { rmsQueue.clear(); }
            emitOutputLevel(interruptedConnection, 0);
            notifyListeners("realtimeState", new JSObject().put("connectionId", interruptedConnection).put("state", "silent"));
        });
    }

    private static double computePcm16Level(byte[] pcm, int offset, int length) {
        if (length < 2) return 0;
        double squares = 0;
        int samples = 0;
        int end = Math.min(pcm.length, offset + length);
        for (int i = offset; i + 1 < end; i += 2) {
            double sample = (short) ((pcm[i] & 255) | (pcm[i + 1] << 8)) / 32768.0;
            squares += sample * sample;
            samples++;
        }
        if (samples == 0) return 0;
        double rms = Math.sqrt(squares / samples);
        return Math.max(0, Math.min(1, (20 * Math.log10(Math.max(rms, 0.000001)) + 54) / 54));
    }

    private void emitOutputLevel(String targetConnectionId, double level) {
        notifyListeners("realtimeOutputLevel", new JSObject().put("connectionId", targetConnectionId).put("level", level));
    }

    private void emitState(String state, String error) { notifyListeners("realtimeState", new JSObject().put("connectionId", connectionId).put("state", state).put("error", error)); }

    private void disconnectInternal() {
        disconnectInternal(false);
    }

    private synchronized void disconnectInternal(boolean forceCancelSocket) {
        generation++;
        if (pendingConnect != null) { pendingConnect.reject("realtime_call_cancelled"); pendingConnect = null; }
        listening = false;
        WebSocket previous = socket;
        socket = null;
        if (previous != null) {
            boolean closing = previous.close(1000, "Client ended call");
            if (forceCancelSocket || !closing) {
                previous.cancel();
            } else {
                // Allow the RFC 6455 Close frame to flush before hard-canceling the underlying socket.
                main.postDelayed(previous::cancel, 400);
            }
        }
        AudioRecord mic = recorder;
        recorder = null;
        if (mic != null) { try { mic.stop(); mic.release(); } catch (RuntimeException ignored) {} }
        if (echo != null) { echo.release(); echo = null; }
        if (audioManager != null) {
            if (audioFocusRequest != null) {
                try { audioManager.abandonAudioFocusRequest(audioFocusRequest); } catch (RuntimeException ignored) {}
                audioFocusRequest = null;
            }
            audioManager.setSpeakerphoneOn(previousSpeakerphone);
            audioManager.setMode(previousAudioMode);
            audioManager = null;
        }
        interruptPlayback();
    }

    @Override protected void handleOnPause() { emitState("disconnected", ""); disconnectInternal(false); super.handleOnPause(); }
    @Override protected void handleOnDestroy() {
        disconnectInternal(true);
        main.removeCallbacksAndMessages(null);
        playback.shutdownNow();
        client.dispatcher().executorService().shutdown();
        super.handleOnDestroy();
    }
}
