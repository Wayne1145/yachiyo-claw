import { createFileRoute, Outlet, useChildMatches } from '@tanstack/react-router'
import { CodingHome } from '@/components/yachiyo/CodingWorkspace'

function DevelopRouteComponent() {
  const hasChildRoute = useChildMatches({ select: (matches) => matches.length > 0 })
  return hasChildRoute ? <Outlet /> : <CodingHome />
}

export const Route = createFileRoute('/develop')({ component: DevelopRouteComponent })
