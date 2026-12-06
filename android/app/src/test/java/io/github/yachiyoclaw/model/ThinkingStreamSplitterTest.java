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
}
