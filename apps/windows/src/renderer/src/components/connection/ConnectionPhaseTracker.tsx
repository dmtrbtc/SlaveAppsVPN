import { motion } from 'framer-motion'
import type { VPNConnectionState } from '@slave-vpn/shared'

interface ConnectionPhaseTrackerProps {
  connectionState: VPNConnectionState
}

export function ConnectionPhaseTracker({ connectionState }: ConnectionPhaseTrackerProps) {
  // The runtime reports the connection state, not per-phase completion. Never
  // turn elapsed time into proof that routing, DNS, handshake or checks passed.
  if (connectionState !== 'connecting' && connectionState !== 'reconnecting') return null
  const isReconnecting = connectionState === 'reconnecting'

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -8 }}
      transition={{ duration: 0.25 }}
      className="w-full max-w-sm"
    >
      <div role="status" className="rounded-2xl border border-border/60 bg-bg-primary/80 overflow-hidden">
        <div className="flex items-center gap-2 px-4 py-2.5 border-b border-border/40">
          <div aria-hidden="true" className="flex gap-0.5">
            {[...Array(3)].map((_, i) => (
              <div
                key={i}
                className="h-1 w-1 rounded-full bg-text-muted animate-pulse"
                style={{ animationDelay: `${i * 0.2}s` }}
              />
            ))}
          </div>
          <span className="text-xs font-medium text-text-primary">
            {isReconnecting ? 'Восстанавливаем соединение…' : 'Устанавливаем соединение…'}
          </span>
        </div>
        <p className="px-4 py-3 text-xs text-text-muted">Ожидаем результат подключения.</p>
      </div>
    </motion.div>
  )
}
