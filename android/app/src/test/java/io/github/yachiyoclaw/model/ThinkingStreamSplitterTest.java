package io.github.yachiyoclaw.model;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public final class ThinkingStreamSplitterTest {
    @Test
    public void splitsThinkTagsAcrossChunkBoundariesWhenEnabled() {
        StringBuilder reasoning = new StringBuilder();
        StringBuilder text = new StringBuilder();
        ThinkingStreamSplitter splitter = new ThinkingStreamSplitter(true);
        ThinkingStreamSplitter.DeltaConsumer sink = (kind, chunk) -> {
            if (StreamDeltaBatcher.KIND_REASONING.equals(kind)) reasoning.append(chunk);
            else text.append(chunk);
        };

        String[] chunks = { "<th", "ink>", "Step 1: ", "analyze", "</th", "ink>\n\n", "Final answer." };
        for (String chunk : chunks) splitter.push(chunk, sink);
        splitter.finish(sink);

        assertEquals("Step 1: analyze", reasoning.toString());
        assertEquals("Final answer.", text.toString());
    }

    @Test
    public void suppressesRawThinkTagsWhenThinkingDisabled() {
        ThinkingStreamSplitter.Result result =
            ThinkingStreamSplitter.split("<think>secret chain of thought</think>\nVisible reply.", false);
        assertEquals("", result.reasoning());
        assertEquals("Visible reply.", result.text());
    }

    @Test
    public void splitsGemma4ThoughtTagsAcrossChunkBoundaries() {
        StringBuilder reasoning = new StringBuilder();
        StringBuilder text = new StringBuilder();
        ThinkingStreamSplitter splitter = new ThinkingStreamSplitter(true);
        ThinkingStreamSplitter.DeltaConsumer sink = (kind, chunk) -> {
            if (StreamDeltaBatcher.KIND_REASONING.equals(kind)) reasoning.append(chunk);
            else text.append(chunk);
        };

        String[] chunks = { "<|thou", "ght>plan", "ning<thou", "ght|>\nDone!" };
        for (String chunk : chunks) splitter.push(chunk, sink);
        splitter.finish(sink);

        assertEquals("planning", reasoning.toString());
        assertEquals("Done!", text.toString());
    }

    @Test
    public void preservesNormalAngleBracketsThatAreNotThinkingTags() {
        ThinkingStreamSplitter.Result result =
            ThinkingStreamSplitter.split("Check 1 < 2 and <table>ok</table>", true);
        assertEquals("", result.reasoning());
        assertEquals("Check 1 < 2 and <table>ok</table>", result.text());
    }

    @Test
    public void splitsOfficialGemma4ChannelThoughtTagsAcrossChunkBoundaries() {
        StringBuilder reasoning = new StringBuilder();
        StringBuilder text = new StringBuilder();
        ThinkingStreamSplitter splitter = new ThinkingStreamSplitter(true);
        ThinkingStreamSplitter.DeltaConsumer sink = (kind, chunk) -> {
            if (StreamDeltaBatcher.KIND_REASONING.equals(kind)) reasoning.append(chunk);
            else text.append(chunk);
        };

        String[] chunks = { "<|chan", "nel>thought\n", "check math", "<chan", "nel|>", "42" };
        for (String chunk : chunks) splitter.push(chunk, sink);
        splitter.finish(sink);

        assertEquals("check math", reasoning.toString());
        assertEquals("42", text.toString());

        ThinkingStreamSplitter.Result hidden =
            ThinkingStreamSplitter.split("<|channel>thought\nhidden cot<channel|>Visible.", false);
        assertEquals("", hidden.reasoning());
        assertEquals("Visible.", hidden.text());
    }

    @Test
    public void handlesTurkishDottedCapitalIWithoutIndexOutOfBoundsAndPreOpenedTemplates() {
        ThinkingStreamSplitter.Result unicodeSafe =
            ThinkingStreamSplitter.split("\u0130stanbul <think>plan \u0130zmir</think>\nAnswer \u0130!", true);
        assertEquals("plan \u0130zmir", unicodeSafe.reasoning());
        assertEquals("\u0130stanbul Answer \u0130!", unicodeSafe.text());

        ThinkingStreamSplitter.Result preOpened =
            ThinkingStreamSplitter.split("pre-opened reasoning</think>\nClean reply.", true);
        assertEquals("pre-opened reasoning", preOpened.reasoning());
        assertEquals("Clean reply.", preOpened.text());

        ThinkingStreamSplitter.Result preOpenedHidden =
            ThinkingStreamSplitter.split("pre-opened reasoning<channel|>Clean reply.", false);
        assertEquals("", preOpenedHidden.reasoning());
        assertEquals("Clean reply.", preOpenedHidden.text());
    }

    @Test
    public void tracksSuppressedThinkingCharsWhenThinkingDisabled() {
        StringBuilder reasoning = new StringBuilder();
        StringBuilder text = new StringBuilder();
        ThinkingStreamSplitter splitter = new ThinkingStreamSplitter(false);
        ThinkingStreamSplitter.DeltaConsumer sink = (kind, chunk) -> {
            if (StreamDeltaBatcher.KIND_REASONING.equals(kind)) reasoning.append(chunk);
            else if (StreamDeltaBatcher.KIND_TEXT.equals(kind)) text.append(chunk);
        };

        splitter.push("<think>unclosed hidden ", sink);
        splitter.push("chain of thought", sink);
        splitter.finish(sink);

        assertEquals("", reasoning.toString());
        assertEquals("", text.toString());
        assertEquals("unclosed hidden chain of thought".length(), splitter.suppressedThinkingChars());
        assertEquals(2, splitter.suppressedThinkingChunks());
    }

    @Test
    public void isolatesPreOpenedStreamingWithExplicitFlagAndOrphanCloseReset() {
        // Explicit startsPreOpened=true streams reasoning directly without emitting reset.
        StringBuilder explicitReasoning = new StringBuilder();
        StringBuilder explicitText = new StringBuilder();
        int[] explicitResets = { 0 };
        ThinkingStreamSplitter explicit = new ThinkingStreamSplitter(true, true);
        ThinkingStreamSplitter.DeltaConsumer explicitSink = (kind, chunk) -> {
            if (ThinkingStreamSplitter.KIND_RESET.equals(kind)) {
                explicitResets[0]++;
                explicitText.setLength(0);
            } else if (StreamDeltaBatcher.KIND_REASONING.equals(kind)) {
                explicitReasoning.append(chunk);
            } else {
                explicitText.append(chunk);
            }
        };
        explicit.push("\nstep 1 ", explicitSink);
        explicit.push("step 2</th", explicitSink);
        explicit.push("ink>\nFinal answer.", explicitSink);
        explicit.finish(explicitSink);

        assertEquals(0, explicitResets[0]);
        assertEquals("step 1 step 2", explicitReasoning.toString());
        assertEquals("Final answer.", explicitText.toString());

        // Auto-detected orphan </think> when startsPreOpened=false emits reset and reclassifies reasoning.
        StringBuilder autoReasoning = new StringBuilder();
        StringBuilder autoText = new StringBuilder();
        int[] autoResets = { 0 };
        ThinkingStreamSplitter auto = new ThinkingStreamSplitter(true, false);
        ThinkingStreamSplitter.DeltaConsumer autoSink = (kind, chunk) -> {
            if (ThinkingStreamSplitter.KIND_RESET.equals(kind)) {
                autoResets[0]++;
                autoText.setLength(0);
            } else if (StreamDeltaBatcher.KIND_REASONING.equals(kind)) {
                autoReasoning.append(chunk);
            } else {
                autoText.append(chunk);
            }
        };
        auto.push("hidden plan ", autoSink);
        auto.push("more</th", autoSink);
        auto.push("ink>\nClean visible reply.", autoSink);
        auto.finish(autoSink);

        assertEquals(1, autoResets[0]);
        assertEquals("hidden plan more", autoReasoning.toString());
        assertEquals("Clean visible reply.", autoText.toString());

        // Same auto-recovery with enableThinking=false resets visible text, suppresses reasoning, and counts chars.
        StringBuilder hiddenText = new StringBuilder();
        int[] hiddenResets = { 0 };
        ThinkingStreamSplitter autoHidden = new ThinkingStreamSplitter(false, false);
        ThinkingStreamSplitter.DeltaConsumer hiddenSink = (kind, chunk) -> {
            if (ThinkingStreamSplitter.KIND_RESET.equals(kind)) {
                hiddenResets[0]++;
                hiddenText.setLength(0);
            } else if (StreamDeltaBatcher.KIND_TEXT.equals(kind)) {
                hiddenText.append(chunk);
            }
        };
        autoHidden.push("secret step", hiddenSink);
        autoHidden.push("</think>\nOnly visible.", hiddenSink);
        autoHidden.finish(hiddenSink);

        assertEquals(1, hiddenResets[0]);
        assertEquals("Only visible.", hiddenText.toString());
        assertEquals("secret step".length(), autoHidden.suppressedThinkingChars());
    }
}
