import { motion } from 'framer-motion'
import { RefreshCw } from 'lucide-react'

interface ReconnectDisplayProps {
  attempts: number
  startedAt: number | null
  canCancelRecovery: boolean
}

export function ReconnectDisplay({ canCancelRecovery }: ReconnectDisplayProps) {
  // The renderer counts entries into the reconnecting state, not actual
  // native retry attempts. Its initial connect timestamp is not recovery time.
  // Keep the existing caller contract but never render those as retry progress.
  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -8 }}
      transition={{ duration: 0.25 }}
      className="w-full max-w-sm"
    >
      <div className="rounded-2xl border border-connecting/25 bg-connecting/5 px-4 py-3 flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <RefreshCw aria-hidden="true" className="h-3.5 w-3.5 text-connecting" />
          <span className="text-xs font-medium text-text-primary">Восстановление соединения</span>
        </div>
        {canCancelRecovery && (
          <p className="text-[11px] text-text-muted leading-relaxed">
            Чтобы остановить восстановление, нажмите кнопку подключения.
          </p>
        )}
      </div>
    </motion.div>
  )
}
