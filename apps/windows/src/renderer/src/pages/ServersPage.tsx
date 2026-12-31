import { useState, useMemo, useEffect, useCallback, useRef } from 'react'
import { motion } from 'framer-motion'
import { Activity, Bot, Search, Star, RefreshCw, Check, Zap, SlidersHorizontal } from 'lucide-react'
import { Input } from '../components/ui/input'
import { Button } from '../components/ui/button'
import { Badge } from '../components/ui/badge'
import { Segmented } from '../components/ui/segmented'
import { LoadingState, ErrorState, EmptyState } from '../components/ui/states'
import { cn, countryFlagEmoji } from '../lib/utils'
import { resolveNodeLatency } from '../lib/node-latency'
import { useServers } from '../hooks/useServers'
import { useSettings, useSettingsMutation } from '../hooks/useSettings'
import {
  useVpnStore,
  selectVpnStatus,
  selectSelectedProxy,
  selectActiveProxy,
  selectAutoMode,
  selectBalancerState,
} from '../stores/vpn.store'
import { useUIStore } from '../stores/ui.store'
import { IS_MOBILE } from '../lib/platform'
import type { Server, ServerAvailability } from '@slave-vpn/shared'
import type { ServerLatencyPayload } from '../../../shared/ipc/types'

type SortKey = 'latency' | 'name' | 'country'
type ProtocolFilter = 'all' | 'reality' | 'vless' | 'vmess' | 'trojan' | 'ss' | 'hysteria2' | 'tuic'

const AVAILABILITY_BADGE: Record<ServerAvailability, { variant: 'ok' | 'warn' | 'bad' | 'neutral'; label: string }> = {
  online:   { variant: 'ok',      label: 'Онлайн'   },
  degraded: { variant: 'warn',    label: 'Нестабильный' },
  offline:  { variant: 'bad',     label: 'Офлайн'   },
  unknown:  { variant: 'neutral', label: 'Неизвестно' },
}

const SORT_OPTIONS: { value: SortKey; label: string }[] = [
  { value: 'latency', label: 'Пинг'   },
  { value: 'name',    label: 'Имя'    },
  { value: 'country', label: 'Страна' },
]

const PROTOCOL_FILTERS: { value: ProtocolFilter; label: string }[] = [
  { value: 'all',      label: 'Все'      },
  { value: 'reality',  label: 'Reality'  },
  { value: 'vless',    label: 'VLESS'    },
  { value: 'vmess',    label: 'VMess'    },
  { value: 'trojan',   label: 'Trojan'   },
  { value: 'ss',       label: 'SS'       },
  { value: 'hysteria2',label: 'HY2'      },
  { value: 'tuic',     label: 'TUIC'     },
]

// ─── Protocol badge ───────────────────────────────────────────────────────────

function protocolBadges(server: Server): Array<{ label: string; tone: 'ok' | 'warn' | 'bad' | 'neutral' }> {
  const badges: Array<{ label: string; tone: 'ok' | 'warn' | 'bad' | 'neutral' }> = []

  if (server.securityType === 'reality') {
    badges.push({ label: 'REALITY', tone: 'warn' })
  } else if (server.securityType === 'tls') {
    badges.push({ label: 'TLS', tone: 'neutral' })
  }

  if (server.transport === 'grpc') badges.push({ label: 'gRPC', tone: 'ok' })
  else if (server.transport === 'ws') badges.push({ label: 'WS', tone: 'ok' })
  else if (server.transport === 'h2') badges.push({ label: 'H2', tone: 'neutral' })

  if (server.proxyType && !['vless', 'trojan'].includes(server.proxyType)) {
    badges.push({ label: server.proxyType.toUpperCase(), tone: 'neutral' })
  }

  return badges
}

function matchesProtocolFilter(server: Server, filter: ProtocolFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'reality') return server.securityType === 'reality'
  return server.proxyType === filter
}

// ─── Latency display ──────────────────────────────────────────────────────────

function LatencyDisplay({ ms, probing, measured }: { ms: number | null; probing?: boolean; measured: number | null | undefined }) {
  if (probing) return <span className="text-[11px] text-text-muted">Проверяем…</span>
  if (ms === null) {
    return <span className="text-[11px] text-text-muted">{measured === null ? 'Нет ответа' : 'Не проверен'}</span>
  }
  return (
    <span className={cn(
      'text-[12px] font-mono',
      ms < 80  ? 'text-connected' :
      'text-text-secondary'
    )}>
      {ms} мс
    </span>
  )
}

// ─── Server row ──────────────────────────────────────────────────────────────

interface ServerRowProps {
  server: Server
  liveLatency: number | null | undefined
  isProbing: boolean
  isSelected: boolean
  isActive: boolean
  isFav: boolean
  isConnecting: boolean
  onSelect: () => void
  onFav: (e: React.MouseEvent) => void
}

function ServerRow({ server, liveLatency, isProbing, isSelected, isActive, isFav, isConnecting, onSelect, onFav }: ServerRowProps) {
  const flag = countryFlagEmoji(server.countryCode)
  const avail = AVAILABILITY_BADGE[server.availability]
  const isOffline = server.availability === 'offline'
  const badges = protocolBadges(server)
  const displayLatency = resolveNodeLatency(liveLatency, server.latencyMs)

  return (
    <div
      className={cn(
        'flex items-stretch rounded-lg border pl-3 pr-1 transition-colors',
        isSelected
          ? 'border-accent/40 bg-accent/5'
          : 'border-border bg-bg-primary hover:bg-bg-secondary hover:border-border-strong',
        isOffline && 'opacity-50'
      )}
    >
      <button
        type="button"
        onClick={onSelect}
        disabled={isOffline || isConnecting}
        className="flex min-w-0 flex-1 items-center gap-2 rounded-md py-2 text-left focus-visible:ring-2 focus-visible:ring-accent"
      >
      {/* Flag */}
      <span className="text-xl leading-none shrink-0">{flag}</span>

      {/* Name + country + protocol badges */}
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-1.5">
          <span className="text-[13px] font-medium text-text-primary truncate">{server.name}</span>
          {isSelected && <Check className="h-3 w-3 text-accent shrink-0" />}
          {isActive && <Activity className="h-3 w-3 text-connected shrink-0" />}
        </div>
        <div className="flex items-center gap-1 mt-0.5 flex-wrap">
          <span className="text-[11px] text-text-muted">{server.countryName}</span>
          {isSelected && <Badge tone="neutral" className="text-[9px] py-0 px-1 h-[14px] leading-none">Выбран</Badge>}
          {isActive && <Badge tone="ok" className="text-[9px] py-0 px-1 h-[14px] leading-none">Активен</Badge>}
          {badges.map(b => (
            <Badge key={b.label} tone={b.tone} className="text-[9px] py-0 px-1 h-[14px] leading-none">
              {b.label}
            </Badge>
          ))}
        </div>
      </div>

      {/* Latency + status — stacked on mobile (narrow column, leaves room for the
          name), inline on desktop. */}
      <div className="flex shrink-0 flex-col items-end gap-1 sm:w-[150px] sm:flex-row sm:items-center sm:justify-end sm:gap-3">
        <LatencyDisplay ms={IS_MOBILE ? liveLatency ?? null : displayLatency} probing={isProbing} measured={liveLatency} />
        {(!IS_MOBILE || isOffline || (!isProbing && typeof liveLatency === 'number')) && (
          <div className="flex sm:w-[90px] sm:justify-center">
            <Badge tone={IS_MOBILE && !isOffline ? 'ok' : avail.variant}>
              {IS_MOBILE && !isOffline ? 'Проверен' : avail.label}
            </Badge>
          </div>
        )}
      </div>

      </button>

      {/* Fav / spinner */}
      <div className="w-12 flex items-center justify-center shrink-0">
        {isConnecting ? (
          <div className="h-4 w-4 rounded-full border-2 border-accent/30 border-t-accent animate-spin" />
        ) : (
          <button
            onClick={onFav}
            className={cn(
              'flex h-12 w-12 items-center justify-center rounded-md transition-opacity focus-visible:ring-2 focus-visible:ring-accent',
              isFav ? 'opacity-100' : 'opacity-25 hover:opacity-70'
            )}
            aria-label={`Избранное: ${server.name}`}
            aria-pressed={isFav}
          >
            <Star className={cn('h-3.5 w-3.5', isFav && 'fill-connecting text-connecting')} />
          </button>
        )}
      </div>
    </div>
  )
}

// ─── Probe hook ───────────────────────────────────────────────────────────────

function useServerProbing(servers: Server[]) {
  const [latencyMap, setLatencyMap] = useState<Map<string, number | null>>(new Map())
  const [probing, setProbing] = useState(false)
  const [probeError, setProbeError] = useState<string | null>(null)
  const run = useRef<{ names: Set<string>; networkChanged: boolean } | null>(null)
  const checked = useRef(false)

  useEffect(() => {
    const stopResults = window.slaveVPN.events.onServerLatency((result: ServerLatencyPayload) => {
      const session = run.current
      if (!session || session.networkChanged || !session.names.has(result.proxyName)) return
      setLatencyMap(prev => new Map(prev).set(result.proxyName, result.success ? result.latencyMs : null))
    })
    const invalidate = () => {
      if (!checked.current) return
      checked.current = false
      if (run.current) run.current.networkChanged = true
      setLatencyMap(new Map())
      setProbeError('Сеть изменилась. Можно проверить серверы ещё раз.')
    }
    const stopNetwork = window.slaveVPN.events.onServerProbeNetworkChanged?.(invalidate)
    return () => { stopResults(); stopNetwork?.() }
  }, [])

  const startProbe = useCallback(async () => {
    if (!servers.length || run.current) return
    const session = { names: new Set(servers.map(server => server.name)), networkChanged: false }
    run.current = session
    checked.current = true
    setLatencyMap(new Map())
    setProbeError(null)
    setProbing(true)
    try {
      const result = await window.slaveVPN.servers.probe()
      if (!result.ok && !session.networkChanged) setProbeError(result.error.message)
    } catch {
      if (!session.networkChanged) setProbeError('Не удалось проверить серверы. Повторите попытку.')
    } finally {
      run.current = null
      setProbing(false)
    }
  }, [servers])

  return { latencyMap, probing, probeError, startProbe }
}

// ─── Best node suggestion ─────────────────────────────────────────────────────

function useBestNode(servers: Server[], latencyMap: Map<string, number | null>): string | null {
  return useMemo(() => {
    let best: { name: string; ms: number } | null = null
    for (const s of servers) {
      const ms = latencyMap.get(s.name)
      if (ms !== null && ms !== undefined && ms > 0) {
        if (best === null || ms < best.ms) best = { name: s.name, ms }
      }
    }
    return best?.name ?? null
  }, [servers, latencyMap])
}

// ─── Main page ────────────────────────────────────────────────────────────────

export function ServersPage() {
  const status = useVpnStore(selectVpnStatus)
  const { notify, serverFavorites, toggleServerFavorite } = useUIStore()
  const { data: servers = [], isLoading, error, refetch, isFetching } = useServers()
  const { data: settings } = useSettings()
  const settingsMutation = useSettingsMutation()

  const [search, setSearch] = useState('')
  const [sortKey, setSortKey] = useState<SortKey>('latency')
  const [protocolFilter, setProtocolFilter] = useState<ProtocolFilter>('all')
  const [connectingId, setConnectingId] = useState<string | null>(null)
  const [showServerOptions, setShowServerOptions] = useState(false)

  const connect = useVpnStore(s => s.connect)
  const setProxy = useVpnStore(s => s.setProxy)
  const selectAuto = useVpnStore(s => s.selectAuto)
  const selectedProxy = useVpnStore(selectSelectedProxy)
  const activeProxy = useVpnStore(selectActiveProxy)
  const autoMode = useVpnStore(selectAutoMode)
  const balancerState = useVpnStore(selectBalancerState)
  const autoActive = IS_MOBILE ? autoMode : (balancerState?.enabled ?? false)
  const compatibilityNode = settings?.realityCompatibilityNode
  const realityTarget = servers.find(s => s.id === selectedProxy && s.securityType === 'reality' && s.proxyType === 'vless')
  const fingerprintTarget = servers.find(s => s.id === selectedProxy &&
    (s.securityType === 'reality' || s.securityType === 'tls'))
  const canChangeCompatibility = status.state === 'disconnected' && !connectingId && !settingsMutation.isPending

  const changeCompatibility = async (node: string | null): Promise<void> => {
    try {
      await settingsMutation.mutateAsync({ realityCompatibilityNode: node })
      notify({ type: 'success', title: node ? 'Тестовый режим включён' : 'Обычная защита восстановлена', message: 'Настройка применится при следующем подключении' })
    } catch (err) {
      notify({ type: 'error', title: 'Настройка не сохранена', message: err instanceof Error ? err.message : String(err) })
    }
  }

  const changeNodeFingerprint = async (name: string, value: string): Promise<void> => {
    const nodeFingerprints = { ...settings?.nodeFingerprints }
    if (value) {
      Object.defineProperty(nodeFingerprints, name, { value, enumerable: true, configurable: true, writable: true })
    } else {
      delete nodeFingerprints[name]
    }
    try {
      await settingsMutation.mutateAsync({ nodeFingerprints })
    } catch {
      notify({ type: 'error', title: 'Не удалось применить отпечаток' })
    }
  }

  const { latencyMap, probing, probeError, startProbe } = useServerProbing(servers)
  const bestNode = useBestNode(servers, latencyMap)

  const handleRefresh = useCallback(async () => {
    await refetch()
  }, [refetch])

  const filtered = useMemo(() => {
    const q = search.toLowerCase()
    const list = servers.filter(s => {
      const matchesSearch = s.name.toLowerCase().includes(q) || s.countryName.toLowerCase().includes(q)
      const matchesFilter = matchesProtocolFilter(s, protocolFilter)
      return matchesSearch && matchesFilter
    })
    return list.sort((a, b) => {
      const af = serverFavorites.includes(a.id) ? 0 : 1
      const bf = serverFavorites.includes(b.id) ? 0 : 1
      if (af !== bf) return af - bf
      if (sortKey === 'latency') {
        const aMs = resolveNodeLatency(latencyMap.get(a.name), IS_MOBILE ? null : a.latencyMs) ?? Infinity
        const bMs = resolveNodeLatency(latencyMap.get(b.name), IS_MOBILE ? null : b.latencyMs) ?? Infinity
        return aMs - bMs
      }
      if (sortKey === 'name') return a.name.localeCompare(b.name)
      return a.countryName.localeCompare(b.countryName)
    })
  }, [servers, search, sortKey, protocolFilter, serverFavorites, latencyMap])

  const handleSelect = async (server: Server) => {
    if (connectingId || server.availability === 'offline') return
    setConnectingId(server.id)
    try {
      const result = await setProxy(server.id)
      if (result === 'superseded') return
      if (result === 'saved') {
        // A saved target is not a connection receipt. Status events drive the active row.
        notify({ type: 'info', title: 'Сервер выбран', message: 'Подключаемся…' })
        await connect()
      } else if (IS_MOBILE && status.state !== 'connected') {
        await connect()
        notify({ type: 'success', title: 'Подключение', message: `→ ${server.name}` })
      } else {
        notify({ type: 'success', title: 'Сервер', message: `→ ${server.name}` })
      }
    } catch (err) {
      notify({ type: 'error', title: 'Ошибка', message: err instanceof Error ? err.message : String(err) })
    } finally {
      setConnectingId(null)
    }
  }

  const handleAuto = async (): Promise<void> => {
    if (connectingId) return
    setConnectingId('SLAVE-AUTO')
    try {
      await selectAuto()
      notify(IS_MOBILE
        ? { type: 'success', title: 'Автовыбор включён', message: 'Будет использован лучший доступный узел' }
        : { type: 'success', title: 'Рекомендации включены', message: 'Для переключения выберите сервер вручную' })
      if (status.state !== 'connected') await connect()
    } catch (err) {
      notify({ type: 'error', title: IS_MOBILE ? 'Ошибка автовыбора' : 'Не удалось включить рекомендации', message: err instanceof Error ? err.message : String(err) })
    } finally {
      setConnectingId(null)
    }
  }

  const showFingerprint = settings && fingerprintTarget && !autoActive && (IS_MOBILE || settings.selectedEngine === 'mihomo')
  const showCompatibility = settings && (IS_MOBILE || settings.selectedEngine === 'mihomo') && (realityTarget || compatibilityNode)
  const hasDiagnostics = Boolean(showFingerprint || showCompatibility)
  const diagnostics = (
    <>
      {showFingerprint && (
        <section className={cn('text-[12px]', IS_MOBILE ? 'py-2' : 'border-b border-border px-6 py-3')}>
          <label htmlFor="node-fingerprint">TLS-отпечаток · {fingerprintTarget.name}</label>
          <select
            id="node-fingerprint"
            className={cn('rounded border border-border bg-bg-secondary px-2 py-1', IS_MOBILE ? 'mt-1 block max-w-full' : 'ml-2')}
            value={settings.nodeFingerprints?.[fingerprintTarget.name] ?? ''}
            disabled={settingsMutation.isPending || connectingId !== null}
            onChange={event => void changeNodeFingerprint(fingerprintTarget.name, event.target.value)}
          >
            <option value="">Как в настройках</option>
            {['chrome', 'firefox', 'safari', 'edge', 'ios', 'android', '360', 'qq'].map(value => (
              <option key={value} value={value} disabled={fingerprintTarget.securityType === 'reality' && value !== 'chrome'}>
                {value}
              </option>
            ))}
          </select>
          {fingerprintTarget.securityType === 'reality' && (
            <p className="mt-1 text-text-muted">Для ручного выбора REALITY в этой сборке проверен Chrome.</p>
          )}
        </section>
      )}

      {showCompatibility && (
        <section className={cn('text-[12px]', IS_MOBILE ? 'py-2' : 'border-b border-border px-6 py-3')} aria-label="Совместимость REALITY">
          <p className="font-medium">Совместимость с Hiddify — экспериментальный режим</p>
          <p className="text-text-muted mt-1">
            Только для ноды «{compatibilityNode || realityTarget?.name}». Отключает ML-KEM,
            дробление рукопожатия и дополнительную проверку pqv. Основная проверка REALITY сохраняется.
            Работоспособность не гарантируется. Для изменения отключите VPN.
          </p>
          <Button
            className={cn('mt-2', IS_MOBILE && 'h-auto min-h-9 whitespace-normal py-1.5 text-left')}
            variant="ghost"
            disabled={!canChangeCompatibility || (!compatibilityNode && autoActive)}
            onClick={() => void changeCompatibility(compatibilityNode ? null : realityTarget?.name ?? null)}
          >
            {compatibilityNode ? 'Отключить тестовый режим и вернуть pqv' : 'Включить для этой ноды без проверки pqv'}
          </Button>
        </section>
      )}
    </>
  )
  const probeButton = (
    <Button
      variant="secondary"
      size="sm"
      className={IS_MOBILE ? 'h-9 px-2' : undefined}
      onClick={() => void startProbe()}
      disabled={!servers.length || probing || isFetching || connectingId !== null}
    >
      <Activity className="h-3.5 w-3.5" />
      Проверить серверы
    </Button>
  )
  const refreshButton = (
    <Button
      variant="ghost"
      size="icon-sm"
      onClick={() => void handleRefresh()}
      disabled={isFetching || probing}
      aria-label="Обновить подписки"
      title="Обновить подписки"
    >
      <RefreshCw className={cn('h-3.5 w-3.5', isFetching && 'animate-spin')} />
    </Button>
  )

  return (
    <div className="flex h-full flex-col bg-bg-base">

      {!IS_MOBILE && diagnostics}
      {IS_MOBILE ? (
        <header className="shrink-0 border-b border-border bg-bg-base px-3 py-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
              <h2 className="text-[15px] font-semibold text-text-primary">Серверы</h2>
              {!isLoading && (
                <span className="text-[11px] tabular-nums text-text-muted" role="status" aria-label={probing ? 'Проверено серверов' : undefined}>
                  {probing ? `${latencyMap.size}/${servers.length}` : filtered.length}
                </span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {probeButton}
              <Button
                variant={autoActive ? 'accent' : 'ghost'}
                size="sm"
                className="h-9 px-2"
                onClick={() => void handleAuto()}
                disabled={connectingId !== null}
                aria-label={status.state === 'connected' ? 'Автовыбор сервера' : 'Подключить авто'}
                aria-pressed={autoActive}
              >
                <Bot className="h-3.5 w-3.5" />
                {status.state === 'connected' ? 'Автовыбор' : 'Подключить авто'}
              </Button>
            </div>
          </div>
          <div className="mt-1 flex items-center gap-1.5">
            <Input
              aria-label="Поиск сервера"
              placeholder="Поиск сервера"
              value={search}
              onChange={event => setSearch(event.target.value)}
              icon={<Search className="h-3.5 w-3.5" />}
            />
            <Button
              variant={showServerOptions || protocolFilter !== 'all' || sortKey !== 'latency' ? 'accent' : 'ghost'}
              size="icon"
              aria-label="Фильтры и настройки"
              aria-expanded={showServerOptions}
              aria-controls="mobile-server-options"
              onClick={() => setShowServerOptions(open => !open)}
            >
              <SlidersHorizontal className="h-4 w-4" />
            </Button>
          </div>
          {probeError && !probing && (
            <p className="mt-1 text-[11px] text-text-muted" role="status">{probeError}</p>
          )}
        </header>
      ) : (
        <div className="px-6 py-4 border-b border-border bg-bg-base shrink-0">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-baseline gap-2">
              <h2 className="text-[15px] font-semibold text-text-primary">Серверы</h2>
              {!isLoading && (
                <span className="text-[12px] text-text-muted">{filtered.length}</span>
              )}
              {bestNode && sortKey === 'latency' && (
                <span className="flex items-center gap-1 text-[11px] text-connected">
                  <Zap className="h-3 w-3" />
                  Лучший: {bestNode}
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              <Button
                variant={autoActive ? 'primary' : 'ghost'}
                size="sm"
                onClick={() => void handleAuto()}
                disabled={connectingId !== null}
              >
                <Bot className="h-3.5 w-3.5" />
                {connectingId === 'SLAVE-AUTO' ? 'Включение...'
                  : status.state !== 'connected' ? 'Подключить и включить рекомендации'
                  : autoActive ? 'Рекомендации включены' : 'Включить рекомендации'}
              </Button>
              {refreshButton}
            </div>
          </div>

          <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2">
            {probeButton}
            <span className="text-[11px] text-text-muted" role="status">
              {probing ? `Проверено ${latencyMap.size} из ${servers.length}` : probeError ?? (IS_MOBILE ? 'HTTPS-запрос через каждый сервер' : '')}
            </span>
          </div>

          {status.state === 'error' && (
            <p role="alert" className="mb-2 text-sm text-text-primary">
              Не удалось подключиться. Проверьте состояние VPN на главном экране.
            </p>
          )}

          {/* Search + sort */}
          <div className="flex items-center gap-2 mb-2">
            <div className="flex-1">
              <Input
                placeholder="Поиск по имени или стране..."
                value={search}
                onChange={e => setSearch(e.target.value)}
                icon={<Search className="h-3.5 w-3.5" />}
              />
            </div>
            <Segmented
              options={SORT_OPTIONS}
              value={sortKey}
              onChange={setSortKey}
              size="sm"
            />
          </div>

          {/* Protocol filter */}
          <div className="flex gap-1 flex-wrap">
            {PROTOCOL_FILTERS.map(f => (
              <button
                key={f.value}
                onClick={() => setProtocolFilter(f.value)}
                className={cn(
                  'text-[10px] px-2 py-0.5 rounded border transition-colors',
                  protocolFilter === f.value
                    ? 'border-accent/60 bg-accent/10 text-accent'
                    : 'border-border text-text-muted hover:border-border-strong hover:text-text-secondary'
                )}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className={cn('min-h-0 flex-1 overflow-y-auto', IS_MOBILE ? 'px-3 py-2' : 'px-6 py-3')}>
        {IS_MOBILE && (
          <section id="mobile-server-options" hidden={!showServerOptions} className="mb-2 rounded-lg border border-border bg-bg-primary p-3 text-[12px]">
            <div className="grid grid-cols-2 gap-2">
              <label className="min-w-0 text-text-muted">
                Сортировка
                <select
                  className="mt-1 block h-9 w-full rounded border border-border bg-bg-secondary px-2 text-text-primary"
                  value={sortKey}
                  onChange={event => setSortKey(event.target.value as SortKey)}
                >
                  {SORT_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              </label>
              <label className="min-w-0 text-text-muted">
                Протокол
                <select
                  className="mt-1 block h-9 w-full rounded border border-border bg-bg-secondary px-2 text-text-primary"
                  value={protocolFilter}
                  onChange={event => setProtocolFilter(event.target.value as ProtocolFilter)}
                >
                  {PROTOCOL_FILTERS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              </label>
            </div>
            <Button
              variant="ghost"
              size="sm"
              className="mt-2 h-9 px-2"
              onClick={() => void handleRefresh()}
              disabled={isFetching || probing}
              aria-label="Обновить подписки"
            >
              <RefreshCw className={cn('h-3.5 w-3.5', isFetching && 'animate-spin')} />
              Обновить подписки
            </Button>
            {hasDiagnostics && (
              <details className="mt-1 border-t border-border pt-1.5">
                <summary className="cursor-pointer rounded px-2 py-2 text-text-secondary">Диагностика подключения</summary>
                {diagnostics}
              </details>
            )}
          </section>
        )}
        {isLoading ? (
          <LoadingState label="Загрузка серверов..." />
        ) : error ? (
          <ErrorState error={error} retry={() => void handleRefresh()} />
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={<Search className="h-8 w-8" />}
            label="Серверы не найдены"
            description={search ? 'Попробуйте изменить запрос' : protocolFilter !== 'all' ? 'Нет серверов с данным протоколом' : 'Нет доступных серверов'}
          />
        ) : (
          <div className="flex flex-col gap-1.5">
            {filtered.map((server, i) => (
              <motion.div
                key={server.id}
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: i * 0.02, duration: 0.18 }}
              >
                <ServerRow
                  server={server}
                  liveLatency={latencyMap.get(server.name)}
                  isProbing={probing && !latencyMap.has(server.name)}
                  isSelected={(!IS_MOBILE || !autoActive) && selectedProxy === server.id}
                  isActive={status.state === 'connected' && (activeProxy === server.id || status.serverName === server.name)}
                  isFav={serverFavorites.includes(server.id)}
                  isConnecting={connectingId === server.id}
                  onSelect={() => void handleSelect(server)}
                  onFav={e => { e.stopPropagation(); toggleServerFavorite(server.id) }}
                />
              </motion.div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
