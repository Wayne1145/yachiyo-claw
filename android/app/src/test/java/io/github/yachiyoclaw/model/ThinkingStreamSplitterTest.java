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
}
