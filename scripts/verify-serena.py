"""Exercise the installed Serena over the actual MCP stdio protocol, without cloud APIs."""
import argparse
import asyncio
import json
import os
import sys
from datetime import timedelta
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--language", choices=["typescript", "java", "kotlin"], default="typescript")
    options = parser.parse_args()
    root = Path(__file__).resolve().parent.parent
    os.environ['SERENA_HOME'] = str(root / '.cache/serena')
    from serena.config.serena_config import ProjectConfig, SerenaConfig
    from serena.project import Project
    from serena.util.file_system import match_path
    configuration = SerenaConfig.from_config_file(generate_if_missing=False)
    project = Project(project_root=str(root), project_config=ProjectConfig.load(root, configuration), serena_config=configuration)
    exclusion_samples = ['.tools/tool.ts', '.cache/runtime.json', '.models/model.gguf', '.keys/signing.jks',
                         '.env', '.codex/config.toml', 'node_modules/pkg/index.ts', 'android/app/build/generated/Example.java']
    # Match hypothetical credential paths without creating or reading secret files.
    exclusions = {path: match_path(path, project._ignore_spec, root_path=str(root)) for path in exclusion_samples}
    parameters = StdioServerParameters(
        command="powershell.exe",
        args=["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(root / "scripts/serena.ps1"), "mcp"],
        cwd=str(root),
    )
    report = {"language": options.language, "calls": [], "exclusions": exclusions}
    error_log = (root / '.cache/serena' / f'mcp-stderr-{options.language}.log').open('w', encoding='utf-8')
    async with stdio_client(parameters, errlog=error_log) as (reader, writer):
        async with ClientSession(reader, writer, read_timeout_seconds=timedelta(seconds=300)) as session:
            initialization = await session.initialize()
            report["server"] = initialization.serverInfo.model_dump()
            tools = await session.list_tools()
            report["tools"] = [tool.name for tool in tools.tools]

            async def call(name, arguments):
                result = await session.call_tool(name, arguments)
                entry = {"tool": name, "arguments": arguments, "result": result.model_dump(mode="json")}
                report["calls"].append(entry)
                print(json.dumps({"tool": name, "isError": result.isError, "text": [item.text[:2500] for item in result.content if item.type == "text"]}, ensure_ascii=True), flush=True)

            if options.language == "typescript":
                path = "src/renderer/stores/session/stream-chunk-processor.ts"
                await call("find_symbol", {"name_path_pattern": "processStreamChunk", "relative_path": path, "include_body": False})
                await call("find_referencing_symbols", {"name_path": "processStreamChunk", "relative_path": path})
                await call("list_memories", {})
                await call("read_memory", {"memory_name": "architecture/persistence-and-concurrency"})
            elif options.language == "java":
                path = "android/app/src/main/java/io/github/yachiyoclaw/sandbox/YachiyoSandboxService.java"
                await call("get_symbols_overview", {"relative_path": path, "depth": 1})
                await call("get_symbols_overview", {"relative_path": "android/app/src/main/java/io/github/yachiyoclaw/sandbox/YachiyoSandboxPlugin.java", "depth": 0})
                await call("find_symbol", {"name_path_pattern": "YachiyoSandboxService", "relative_path": path})
                await call("find_referencing_symbols", {"name_path": "YachiyoSandboxService", "relative_path": path})
            else:
                path = "android/app/src/main/java/io/github/yachiyoclaw/model/LiteRtLmRunner.kt"
                await call("get_symbols_overview", {"relative_path": path, "depth": 1})
                await call("find_symbol", {"name_path_pattern": "LiteRtLmRunner", "relative_path": path})
                await call("find_referencing_symbols", {"name_path": "LiteRtLmRunner", "relative_path": path})
                await call("find_symbol", {"name_path_pattern": "LiteRtLmRunner/jsonValue", "relative_path": path})
                await call("find_referencing_symbols", {"name_path": "LiteRtLmRunner/jsonValue", "relative_path": path})
    target = root / ".cache/serena" / f"mcp-verification-{options.language}.json"
    def text_for(name, symbol=None):
        entries = [entry for entry in report['calls'] if entry['tool'] == name and (symbol is None or entry['arguments'].get('name_path') == symbol)]
        return '\n'.join(item['text'] for entry in entries for item in entry['result']['content'] if item['type'] == 'text')

    forbidden = {'activate_project', 'execute_shell_command', 'replace_symbol_body', 'write_memory', 'delete_memory', 'rename_symbol'}
    checks = {
        'excluded_paths_blocked': all(exclusions.values()),
        'source_not_ignored': not project.is_ignored_path('src/renderer/stores/session/stream-chunk-processor.ts'),
        'retrieval_only_tools': not bool(forbidden.intersection(report['tools'])),
        'all_tool_calls_succeeded': all(not entry['result']['isError'] for entry in report['calls']),
        'nonempty_symbol_definition': 'body_location' in text_for('find_symbol'),
    }
    if options.language == 'typescript':
        references = text_for('find_referencing_symbols')
        checks['cross_file_references'] = all(name in references for name in ['orchestration.ts', 'taskSessionActions.ts', 'stream-chunk-processor.test.ts'])
        checks['memory_read'] = 'Persistence and concurrency regression invariants' in text_for('read_memory')
    else:
        references = text_for('find_referencing_symbols')
        checks['local_references'] = 'content_around_reference' in references
        report['limitations'] = {
            'cross_file_references_observed': ('YachiyoSandboxPlugin.java' in references) if options.language == 'java' else ('.java' in references),
            'android_gradle_type_resolution_verified': False,
        }
    report['checks'] = checks
    target.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    error_log.close()
    print(json.dumps({'checks': checks, 'limitations': report.get('limitations', {})}), flush=True)
    if not all(checks.values()):
        sys.exit(1)


if __name__ == "__main__":
    asyncio.run(main())
