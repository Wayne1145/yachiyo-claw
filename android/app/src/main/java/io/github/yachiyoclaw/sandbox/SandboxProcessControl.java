package io.github.yachiyoclaw.sandbox;

import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Stops a single PRoot invocation and its process group. */
final class SandboxProcessControl {
    private static final Pattern PROCESS_PID = Pattern.compile("\\bpid=(\\d+)");

    private SandboxProcessControl() {}

    static int pid(Process process) {
        // Android's Process lacks a public pid() method. Its ProcessImpl includes the pid in toString().
        Matcher match = PROCESS_PID.matcher(process.toString());
        return match.find() ? Integer.parseInt(match.group(1)) : 0;
    }

    static void terminate(Process process) {
        if (!process.isAlive()) return;
        int pid = pid(process);
        try {
            // Never signal the inherited Android process group if cancellation wins before setsid.
            if (pid > 1 && ownsSession(pid) && process.isAlive()) {
                Os.kill(-pid, OsConstants.SIGKILL);
            }
        } catch (IOException | ErrnoException | SecurityException ignored) {
            // The invocation may have exited while /proc was being read.
        } finally {
            process.destroyForcibly();
        }
    }

    private static boolean ownsSession(int pid) throws IOException {
        File stat = new File("/proc/" + pid + "/stat");
        return ownsSession(new String(Files.readAllBytes(stat.toPath()), StandardCharsets.US_ASCII), pid);
    }

    static boolean ownsSession(String stat, int pid) {
        // comm is parenthesized and can contain spaces and closing parentheses.
        int endOfName = stat.lastIndexOf(')');
        if (endOfName < 0) return false;
        String[] fields = stat.substring(endOfName + 1).trim().split("\\s+", 5);
        String expected = Integer.toString(pid);
        return fields.length >= 4 && expected.equals(fields[2]) && expected.equals(fields[3]);
    }
}
