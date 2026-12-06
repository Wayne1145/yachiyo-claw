import { createFileRoute } from '@tanstack/react-router'
import { AndroidTasksWorkspace } from '@/components/yachiyo/AndroidWorkspaceHome'

export const Route = createFileRoute('/tasks')({
  component: TasksRoute,
})

function TasksRoute() {
  return <AndroidTasksWorkspace />
}
