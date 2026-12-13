import { base } from './base'
import { archivePush } from './archivePush'
import { automations } from './automations'
import { biometrics } from './biometrics'
import { biometricShadow } from './biometricShadow'
import { biometricTuning } from './biometricTuning'
import { calibration } from './calibration'
import { curveTemplates } from './curveTemplates'
import { databases } from './databases'
import { device } from './device'
import { environment } from './environment'
import { health } from './health'
import { homekit } from './homekit'
import { mqtt } from './mqtt'
import { pumpAlerts } from './pumpAlerts'
import { raw } from './raw'
import { runOnce } from './runOnce'
import { schedules } from './schedules'
import { settings } from './settings'
import { sleepStages } from './sleepStages'
import { system } from './system'
import { waterLevel } from './waterLevel'
import { workshop } from './workshop'

export const demoRouters = {
  base,
  archivePush,
  automations,
  biometrics,
  biometricTuning,
  biometricShadow,
  calibration,
  curveTemplates,
  databases,
  device,
  environment,
  health,
  homekit,
  mqtt,
  pumpAlerts,
  raw,
  runOnce,
  schedules,
  settings,
  sleepStages,
  system,
  waterLevel,
  workshop,
} as const

type AnyHandler = (input: unknown) => unknown

export async function resolveDemoCall(path: string, input: unknown): Promise<unknown> {
  const [routerName, procedure] = path.split('.')
  const router = demoRouters[routerName as keyof typeof demoRouters] as Record<string, AnyHandler | undefined> | undefined
  const handler = router?.[procedure]
  if (!handler) throw new Error(`Not available in the demo (${path})`)
  return handler(input)
}
