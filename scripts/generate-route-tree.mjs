import { generator, getConfig } from '@tanstack/router-generator'

const config = getConfig({
  target: 'react',
  autoCodeSplitting: true,
  routesDirectory: './src/renderer/routes',
  generatedRouteTree: './src/renderer/routeTree.gen.ts',
  routeFileIgnorePattern: '\\.(test|spec)\\.(ts|tsx|js|jsx)$',
})

await generator(config, process.cwd())
