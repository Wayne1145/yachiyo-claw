import { Badge, Button, Group, Kbd, Radio, Stack, Switch, Text, Textarea, TextInput } from '@mantine/core'
import { useForm } from '@mantine/form'
import { Capacitor } from '@capacitor/core'
import pTimeout from 'p-timeout'
import { type FC, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { MCPServer } from '@/packages/mcp/controller'
import type { MCPServerConfig } from '@/packages/mcp/types'
import { mobileMcpController } from '@/mobile/mcp-mobile-controller'
import { trackEvent } from '@/utils/track'
import { getConfigFromFormValues, getFormValuesFromConfig, type MCPServerConfigFormValues } from './utils'

interface ConnectionTestingResult {
  config: MCPServerConfig
  tools: { name: string; description?: string }[]
  error?: Error
}

const TestingResult: FC<{ result: ConnectionTestingResult }> = ({ result }) => {
  const { t } = useTranslation()
  if (result.error) {
    return (
      <div className="settings-subcard">
        <Text size="sm" c="chatbox-error" className="whitespace-pre-line overflow-x-auto">
          {result.error.message}
        </Text>
        {result.error.message.includes('ENOENT') && result.config.transport.type === 'stdio' && (
          <Text size="sm" c="chatbox-primary" mt="sm">
            {t('Make sure you have the following command installed:')} <Kbd>{result.config.transport.command}</Kbd>
          </Text>
        )}
      </div>
    )
  }
  return (
    <div className="settings-subcard">
      <Text size="sm" fw={600} mb="xs">
        {result.tools.length > 0 ? t('Tools') : t('Connection successful!')}
      </Text>
      {result.tools.length > 0 && (
        <Group gap="xs" wrap="wrap">
          {result.tools.map((tool) => (
            <Badge key={tool.name} color="chatbox-brand" variant="light" size="sm" className="!lowercase">
              {tool.name}
            </Badge>
          ))}
        </Group>
      )}
    </div>
  )
}

const ConfigForm: FC<{
  mode: 'add' | 'edit'
  config: MCPServerConfig
  onSave: (config: MCPServerConfig) => void
  onDelete: (id: string) => void
}> = (props) => {
  const { t } = useTranslation()
  const isNative = Capacitor.isNativePlatform()
  const formRef = useRef<HTMLFormElement>(null)
  const [testing, setTesting] = useState(false)
  const [authorizing, setAuthorizing] = useState(false)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [testingResult, setTestingResult] = useState<ConnectionTestingResult | null>()
  const testingAbortController = useRef<AbortController | null>(null)
  const testingRunIdRef = useRef(0)

  const cancelTesting = useCallback(() => {
    testingRunIdRef.current += 1
    testingAbortController.current?.abort()
    testingAbortController.current = null
    setTesting(false)
  }, [])

  useEffect(() => {
    return () => {
      testingRunIdRef.current += 1
      testingAbortController.current?.abort()
      testingAbortController.current = null
    }
  }, [])

  const form = useForm<MCPServerConfigFormValues>({
    mode: 'controlled',
    initialValues: getFormValuesFromConfig(props.config),
  })

  const testConnection = async () => {
    if (formRef.current && !formRef.current.reportValidity()) {
      return
    }
    const config = getConfigFromFormValues(form.getValues())
    const runId = ++testingRunIdRef.current
    testingAbortController.current?.abort()
    const controller = new AbortController()
    testingAbortController.current = controller
    console.debug('Testing connection with config', config)
    setTesting(true)
    setTestingResult(null)
    trackEvent('test_mcp_server_connection', { type: config.transport.type })
    try {
      if (isNative) {
        const result = await mobileMcpController.testConnection(config)
        if (testingRunIdRef.current !== runId || controller.signal.aborted) {
          return
        }
        if (!result.ok) throw new Error(result.error || 'MCP connection failed')
        setTestingResult({ config, tools: [] })
        return
      }
      const server = new MCPServer(config.transport)
      await pTimeout(server.start(), {
        milliseconds: 5 * 60_000,
        signal: controller.signal,
      })
      if (testingRunIdRef.current !== runId || controller.signal.aborted) {
        void server.stop().catch(() => undefined)
        return
      }
      if (server.status.state !== 'running') {
        throw new Error(server.status.error || `Failed to start server: ${server.status.state}`)
      }
      const tools = await server.getAvailableTools()
      if (testingRunIdRef.current !== runId || controller.signal.aborted) {
        void server.stop().catch(() => undefined)
        return
      }
      setTestingResult({
        config,
        tools: Object.keys(tools).map((name) => ({ name, description: tools[name].description })),
      })
      await server.stop()
    } catch (err) {
      if (testingRunIdRef.current !== runId || controller.signal.aborted) {
        return
      }
      setTestingResult({ config, error: err as Error, tools: [] })
    } finally {
      if (testingRunIdRef.current === runId) {
        testingAbortController.current = null
        setTesting(false)
      }
    }
  }

  const startOAuth = async () => {
    if (formRef.current && !formRef.current.reportValidity()) return
    const config = getConfigFromFormValues(form.getValues())
    if (config.transport.type !== 'http' || !config.transport.oauth?.enabled) return
    setAuthorizing(true)
    setTestingResult(null)
    try {
      await mobileMcpController.beginOAuth(config)
    } catch (error) {
      setTestingResult({ config, error: error as Error, tools: [] })
    } finally {
      setAuthorizing(false)
    }
  }

  const handleSubmit = (values: typeof form.values) => {
    console.debug('form onSubmit', values)
    trackEvent('save_mcp_server', { type: values.transport.type, name: values.name })
    return props.onSave(getConfigFromFormValues(values))
  }

  const canSave =
    Boolean(form.values.name.trim()) &&
    (form.values.transport.type === 'stdio'
      ? Boolean(form.values.transport.command?.trim())
      : Boolean(form.values.transport.url?.trim()))

  return (
    <form ref={formRef} onSubmit={form.onSubmit(handleSubmit)}>
      <Stack gap="md">
        <TextInput label={t('Name')} required {...form.getInputProps('name')} />
        {(!isNative || form.values.transport.type === 'stdio') && (
          <Radio.Group
            required
            label={t('Type')}
            {...form.getInputProps('transport.type')}
            labelProps={{ fw: 600, mb: 'xs' }}
          >
            <Group gap="md" wrap="wrap">
              <Radio variant="outline" size="sm" value="http" label={t('Remote (http/sse)')} />
              <Radio variant="outline" size="sm" value="stdio" label={t('Local (stdio)')} disabled={isNative} />
            </Group>
          </Radio.Group>
        )}
        {form.values.transport.type === 'stdio' && (
          <>
            <Textarea
              label={t('Command')}
              placeholder="npx mcp-server arg1 arg2..."
              required
              autosize
              minRows={1}
              {...form.getInputProps('transport.command')}
            />
            <Textarea
              label={t('Environment Variables')}
              placeholder="KEY=VALUE"
              autosize
              minRows={3}
              {...form.getInputProps('transport.env')}
            />
          </>
        )}
        {form.values.transport.type === 'http' && (
          <>
            <TextInput
              label={t('URL')}
              required
              placeholder="https://..."
              {...form.getInputProps('transport.url')}
            />
            <Textarea
              label={t('HTTP Header')}
              placeholder="NAME=VALUE"
              autosize
              minRows={3}
              {...form.getInputProps('transport.headers')}
            />
            {isNative && (
              <>
                <Switch
                  label={t('OAuth 2.1 (PKCE)')}
                  {...form.getInputProps('transport.oauthEnabled', { type: 'checkbox' })}
                />
                {form.values.transport.oauthEnabled && (
                  <Stack gap="sm">
                    <TextInput
                      label={t('Client ID')}
                      placeholder={String(t('Leave blank for dynamic registration'))}
                      {...form.getInputProps('transport.oauthClientId')}
                    />
                    <TextInput
                      label={t('Scopes')}
                      placeholder="mcp:tools mcp:resources"
                      {...form.getInputProps('transport.oauthScopes')}
                    />
                    <TextInput
                      label={t('Resource metadata URL')}
                      placeholder="https://.../.well-known/oauth-protected-resource"
                      {...form.getInputProps('transport.oauthResourceMetadataUrl')}
                    />
                  </Stack>
                )}
              </>
            )}
          </>
        )}
        {confirmingDelete ? (
          <div className="settings-callout" data-tone="error" role="alert">
            <Stack gap="sm">
              <Text size="sm" fw={580}>
                {t('Are you sure you want to delete this server?')}
              </Text>
              <AdaptiveModal.Actions>
                <Button variant="default" onClick={() => setConfirmingDelete(false)}>
                  {t('Cancel')}
                </Button>
                <Button
                  color="red"
                  onClick={() => {
                    setConfirmingDelete(false)
                    props.onDelete(props.config.id)
                  }}
                >
                  {t('Delete')}
                </Button>
              </AdaptiveModal.Actions>
            </Stack>
          </div>
        ) : (
          <AdaptiveModal.Actions>
            {props.mode === 'edit' && (
              <Button variant="subtle" color="red" onClick={() => setConfirmingDelete(true)}>
                {t('Delete')}
              </Button>
            )}
            {isNative && form.values.transport.type === 'http' && form.values.transport.oauthEnabled && (
              <Button variant="light" onClick={startOAuth} loading={authorizing} disabled={testing}>
                {t('Login with OAuth')}
              </Button>
            )}
            {testing && (
              <Button variant="subtle" color="red" onClick={cancelTesting}>
                {t('Cancel')}
              </Button>
            )}
            <Button variant="default" onClick={testConnection} loading={testing} disabled={testing || !canSave}>
              {t('Test')}
            </Button>
            <Button type="submit" disabled={!canSave}>
              {t('Save')}
            </Button>
          </AdaptiveModal.Actions>
        )}
        {testingResult && <TestingResult result={testingResult} />}
      </Stack>
    </form>
  )
}

interface Props {
  mode?: 'add' | 'edit'
  config: MCPServerConfig | null
  onClose: () => void
  onSave: (config: MCPServerConfig) => void
  onDelete: (id: string) => void
}

export const ConfigModal: FC<Props> = (props) => {
  const { t } = useTranslation()
  return (
    <AdaptiveModal
      size="lg"
      opened={!!props.config}
      onClose={props.onClose}
      title={props.mode === 'edit' ? t('Edit MCP Server') : t('Add MCP Server')}
      centered
      className="settings-surface"
    >
      {props.mode && props.config && (
        <ConfigForm mode={props.mode} config={props.config} onSave={props.onSave} onDelete={props.onDelete} />
      )}
    </AdaptiveModal>
  )
}
