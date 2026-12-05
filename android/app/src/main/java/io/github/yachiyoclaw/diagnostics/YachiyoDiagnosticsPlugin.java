package io.github.yachiyoclaw.diagnostics;

import android.content.ClipData;
import android.content.Intent;
import android.net.Uri;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.util.ArrayList;
import org.json.JSONObject;

@CapacitorPlugin(name = "YachiyoDiagnostics")
public final class YachiyoDiagnosticsPlugin extends Plugin {
    @PluginMethod public void append(PluginCall call) {
        JSArray input = call.getArray("entries");
        if (input == null || input.length() > DiagnosticRecord.MAX_BATCH) {
            call.reject("diagnostics_batch_invalid");
            return;
        }
        ArrayList<DiagnosticRecord> entries = new ArrayList<>();
        for (int index = 0; index < input.length(); index++) {
            JSONObject item = input.optJSONObject(index);
            if (item == null) continue;
            entries.add(DiagnosticRecord.sanitized(item.optString("source"), item.optString("event"),
                item.optString("level"), item.optString("kind"), item.optInt("line"), item.optInt("column"),
                item.optInt("httpStatus"), item.optLong("durationMs")));
        }
        DiagnosticStore.IO.execute(() -> {
            try {
                DiagnosticStore.get(getContext()).append(entries);
                call.resolve();
            } catch (RuntimeException ignored) {
                call.reject("diagnostics_storage_unavailable");
            }
        });
    }

    @PluginMethod public void share(PluginCall call) {
        DiagnosticStore.IO.execute(() -> {
            try {
                File file = DiagnosticStore.get(getContext()).exportTo(new File(getContext().getCacheDir(), "diagnostic-exports"));
                Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", file);
                Intent share = new Intent(Intent.ACTION_SEND).setType("text/plain");
                share.putExtra(Intent.EXTRA_STREAM, uri);
                share.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                share.setClipData(ClipData.newRawUri(file.getName(), uri));
                getActivity().runOnUiThread(() -> {
                    try {
                        getActivity().startActivity(Intent.createChooser(share, null));
                        call.resolve();
                    } catch (RuntimeException ignored) {
                        call.reject("diagnostics_share_failed");
                    }
                });
            } catch (Exception ignored) {
                call.reject("diagnostics_export_failed");
            }
        });
    }

    @PluginMethod public void read(PluginCall call) {
        DiagnosticStore.IO.execute(() -> {
            try {
                call.resolve(new JSObject().put("text", DiagnosticStore.get(getContext()).readText()));
            } catch (Exception ignored) {
                call.reject("diagnostics_export_failed");
            }
        });
    }

    @PluginMethod public void clear(PluginCall call) {
        DiagnosticStore.IO.execute(() -> {
            try {
                DiagnosticStore.get(getContext()).clear();
                call.resolve();
            } catch (RuntimeException ignored) {
                call.reject("diagnostics_storage_unavailable");
            }
        });
    }
}
