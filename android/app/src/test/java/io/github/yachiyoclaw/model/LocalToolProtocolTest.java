package io.github.yachiyoclaw.model;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.util.List;
import java.util.Set;
import org.junit.Test;

public final class LocalToolProtocolTest {
    @Test
    public void recognizesOnlyAllowlistedStructuredCalls() {
        String output = "Checking.<tool_call>{\"name\":\"device_info\",\"arguments\":{}}</tool_call>";
        List<LocalToolProtocol.ProtocolMatch> matches =
            LocalToolProtocol.findKnownCalls(output, Set.of("device_info"));

        assertEquals(1, matches.size());
        assertEquals("device_info", matches.get(0).name);
        assertEquals("Checking.", output.substring(0, matches.get(0).start));
    }

    @Test
    public void ignoresUnknownToolsAndCapsCallsPerTurn() {
        String unknown = "<tool_call>{\"name\":\"shell_anything\",\"arguments\":{}}</tool_call>";
        assertEquals(0, LocalToolProtocol.findKnownCalls(unknown, Set.of("device_info")).size());

        String known = "<tool_call>{\"name\":\"device_info\",\"arguments\":{}}</tool_call>";
        assertEquals(4, LocalToolProtocol.findKnownCalls(known.repeat(8), Set.of("device_info")).size());
    }

    @Test
    public void compactsLiteRtSystemInstructionsWithoutDroppingPriorityEdges() {
        String value = "IDENTITY:" + "a".repeat(4_000) + ":TOOL_POLICY";
        String compacted = LocalToolProtocol.compactLiteRtSystemInstruction(value);

        assertEquals(2_400, compacted.length());
        assertTrue(compacted.startsWith("IDENTITY:"));
        assertTrue(compacted.endsWith(":TOOL_POLICY"));
    }

    @Test
    public void compactsAgentBlocksWithoutBrokenTagsOrContradictorySandboxPolicy() {
        String value = "model metadata\n"
            + "<agent_soul>" + "s".repeat(1_000) + "</agent_soul>"
            + "<agent_operating_instructions>" + "a".repeat(1_000) + "</agent_operating_instructions>"
            + "<long_term_memory>" + "m".repeat(500) + "</long_term_memory>"
            + "<sandbox_status>The local Linux sandbox is unavailable.</sandbox_status>"
            + "<local_linux_sandbox>AVAILABLE " + "x".repeat(1_000) + "</local_linux_sandbox>"
            + "<skills_policy>" + "k".repeat(500) + "</skills_policy>"
            + "<phone_control>disabled</phone_control>";
        String compacted = LocalToolProtocol.compactLiteRtSystemInstruction(value);

        assertTrue(compacted.length() <= 2_400);
        assertTrue(compacted.contains("</agent_soul>"));
        assertTrue(compacted.contains("</agent_operating_instructions>"));
        assertTrue(compacted.contains("</sandbox_status>"));
        assertTrue(!compacted.contains("<local_linux_sandbox>"));
    }

    @Test
    public void compactsXmlTaggedBlocksEvenWhenOpeningTagsCarryAttributes() {
        String value = "intro\n"
            + "<agent_soul version=\"2\" mode=\"local\">You are Yachiyo.\n" + "s".repeat(1_500) + "</agent_soul>"
            + "<sandbox_status enabled=\"false\">Sandbox is disabled on this device.</sandbox_status>"
            + "<local_linux_sandbox>AVAILABLE " + "x".repeat(1_500) + "</local_linux_sandbox>";
        String compacted = LocalToolProtocol.compactLiteRtSystemInstruction(value);

        assertTrue(compacted.length() <= 2_400);
        assertTrue(compacted.contains("<agent_soul>\nYou are Yachiyo.\n</agent_soul>"));
        assertTrue(compacted.contains("<sandbox_status>\nSandbox is disabled on this device.\n</sandbox_status>"));
        assertTrue(!compacted.contains("<local_linux_sandbox>"));
    }

    @Test
    public void recognizesFencedToolCallsAndSanitizesTrailingCommasOutsideStrings() {
        String fenced = "Done.<tool_call>\n```json\n{\"name\":\"device_info\",\"arguments\":{\"note\":\"a, }\", \"list\":[1,2,],}}\n```\n</tool_call>";
        List<LocalToolProtocol.ProtocolMatch> matches =
            LocalToolProtocol.findKnownCalls(fenced, Set.of("device_info"));
        assertEquals(1, matches.size());
        assertEquals("device_info", matches.get(0).name);
        assertEquals(
            "{\"name\":\"device_info\",\"arguments\":{\"note\":\"a, }\", \"list\":[1,2]}}",
            LocalToolProtocol.sanitizeToolCallJson(matches.get(0).payload)
        );
    }

    @Test
    public void validatesTopLevelToolNameEvenWhenArgumentsAppearFirstWithNestedNameKey() {
        String spoofed = "<tool_call>{\"arguments\":{\"name\":\"device_info\"},\"name\":\"shell_exec\"}</tool_call>";
        assertEquals(0, LocalToolProtocol.findKnownCalls(spoofed, Set.of("device_info")).size());

        String legitimate = "<tool_call>{\"arguments\":{\"name\":\"pixel\"},\"name\":\"device_info\"}</tool_call>";
        List<LocalToolProtocol.ProtocolMatch> matches =
            LocalToolProtocol.findKnownCalls(legitimate, Set.of("device_info"));
        assertEquals(1, matches.size());
        assertEquals("device_info", matches.get(0).name);
    }

    @Test
    public void parsesGemma4NativeCallsWithStringDelimitersNestedObjectsAndAllowlist() {
        String output = "Checking."
            + "<|call>call:get_weather{city:<|\"|>Tokyo, {JP} <call|> \"ok\"<|\"|>,days:3,detailed:true,"
            + "meta:{unit:<|\"|>metric<|\"|>},tags:[<|\"|>rain<|\"|>,<|\"|>wind<|\"|>]}<call|>"
            + " Done.";
        List<LocalToolProtocol.ProtocolMatch> matches =
            LocalToolProtocol.findKnownGemma4Calls(output, Set.of("get_weather"));

        assertEquals(1, matches.size());
        assertEquals("get_weather", matches.get(0).name);
        assertEquals("Checking.", output.substring(0, matches.get(0).start));
        assertEquals(" Done.", output.substring(matches.get(0).end));
        assertEquals(
            "{\"city\":\"Tokyo, {JP} <call|> \\\"ok\\\"\",\"days\":3,\"detailed\":true,"
                + "\"meta\":{\"unit\":\"metric\"},\"tags\":[\"rain\",\"wind\"]}",
            matches.get(0).payload
        );
    }

    @Test
    public void resolvesDefaultApiNamespaceAndEnforcesAllowlistAndCapsOnGemma4Calls() {
        String namespaced = "<|call>call:default_api:device_info{}<call|>";
        List<LocalToolProtocol.ProtocolMatch> allowed =
            LocalToolProtocol.findKnownGemma4Calls(namespaced, Set.of("device_info"));
        assertEquals(1, allowed.size());
        assertEquals("device_info", allowed.get(0).name);
        assertEquals("{}", allowed.get(0).payload);

        String disallowed = "<|call>call:default_api:shell_exec{cmd:<|\"|>id<|\"|>}<call|>";
        assertEquals(0, LocalToolProtocol.findKnownGemma4Calls(disallowed, Set.of("device_info")).size());

        String malformed = "<|call>call:device_info{broken}<call|>";
        assertEquals(0, LocalToolProtocol.findKnownGemma4Calls(malformed, Set.of("device_info")).size());

        String repeated = "<|call>call:device_info{}<call|>".repeat(6);
        assertEquals(4, LocalToolProtocol.findKnownGemma4Calls(repeated, Set.of("device_info")).size());
    }

    @Test
    public void recoversUnclosedTrailingGemma4CallsAndSupportsXmlEscapeCloser() {
        // Missing trailing <call|> after complete {...} (e.g., EOS/maxTokens) recovers cleanly.
        String unclosedEos = "Checking.<|call>call:get_weather{city:<|\"|>Tokyo<|\"|>,days:2}";
        List<LocalToolProtocol.ProtocolMatch> eosMatches =
            LocalToolProtocol.findKnownGemma4Calls(unclosedEos, Set.of("get_weather"));
        assertEquals(1, eosMatches.size());
        assertEquals("get_weather", eosMatches.get(0).name);
        assertEquals("{\"city\":\"Tokyo\",\"days\":2}", eosMatches.get(0).payload);
        assertEquals(unclosedEos.length(), eosMatches.get(0).end);

        // Truncated mid-closer (<ca) recovers cleanly and strips partial tag.
        String midCloser = "<|call>call:get_weather{city:<|\"|>Osaka<|\"|>}<ca";
        List<LocalToolProtocol.ProtocolMatch> midMatches =
            LocalToolProtocol.findKnownGemma4Calls(midCloser, Set.of("get_weather"));
        assertEquals(1, midMatches.size());
        assertEquals("{\"city\":\"Osaka\"}", midMatches.get(0).payload);
        assertEquals(midCloser.length(), midMatches.get(0).end);

        // Back-to-back unclosed call followed immediately by another <|call> recovers both.
        String backToBack = "<|call>call:a{x:1}<|call>call:b{y:<|\"|>ok<|\"|>}<call|>";
        List<LocalToolProtocol.ProtocolMatch> multi =
            LocalToolProtocol.findKnownGemma4Calls(backToBack, Set.of("a", "b"));
        assertEquals(2, multi.size());
        assertEquals("a", multi.get(0).name);
        assertEquals("b", multi.get(1).name);

        // Unclosed call followed by arbitrary prose is NOT misclassified.
        String prose = "<|call>call:device_info{} some trailing prose";
        assertEquals(0, LocalToolProtocol.findKnownGemma4Calls(prose, Set.of("device_info")).size());

        // FunctionGemma XML-style </escape> closer works identically to symmetric <escape>.
        assertEquals(
            "{\"city\":\"Tokyo, {JP}\",\"note\":\"ok\"}",
            LocalToolProtocol.convertGemma4ObjectToJson("{city:<escape>Tokyo, {JP}</escape>,note:<escape>ok<escape>}")
        );
    }
}
