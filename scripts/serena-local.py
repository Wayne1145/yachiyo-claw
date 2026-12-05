"""Pinned official Serena CLI with project-scoped JDTLS initialization settings."""
from importlib.metadata import version
from pathlib import Path

from solidlsp.language_servers.eclipse_jdtls import EclipseJDTLS
from serena.cli import top_level


if version('serena-agent') != '1.7.0':
    raise RuntimeError('Review the local JDTLS initialization adapter before upgrading Serena.')

original_initialize = EclipseJDTLS._create_base_initialize_params


def project_initialize(language_server):
    parameters = original_initialize(language_server)
    options = parameters['initializationOptions']
    # Serena 1.7.0 otherwise hard-codes the repository root here, importing ignored toolchains.
    options['workspaceFolders'] = [Path(folder).as_uri() for folder in language_server._abs_workspace_folders_all]
    imports = options['settings']['java']['import']
    # Retrieval must not execute Gradle/Maven builds or import downloaded upstream projects.
    imports['gradle']['enabled'] = False
    imports['maven']['enabled'] = False
    options['settings']['java']['configuration']['updateBuildConfiguration'] = 'disabled'
    options['settings']['java']['project'] = {'sourcePaths': ['app/src/main/java', 'app/src/test/java', 'src/main/java', 'src/test/java']}
    imports['exclusions'] = list(dict.fromkeys(imports.get('exclusions', []) + [
        '**/.tools/**', '**/.cache/**', '**/.research/**', '**/.models/**',
        '**/.git/**', '**/.keys/**', '**/.workbuddy/**', '**/.artifacts/**',
        '**/.codex/**', '**/.agents/**', '**/.claude/**',
        '**/build/**', '**/dist/**', '**/.gradle/**', '**/.cxx/**',
        '**/third_party/**', '**/vendor/**',
    ]))
    return parameters


EclipseJDTLS._create_base_initialize_params = project_initialize

if __name__ == '__main__':
    top_level()
