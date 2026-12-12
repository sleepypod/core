import { baseRouter } from './base'
import { z } from 'zod'
import { publicProcedure, router } from '@/src/server/trpc'
import { deviceRouter } from './device'
import { settingsRouter } from './settings'
import { schedulesRouter } from './schedules'
import { biometricsRouter } from './biometrics'
import { healthRouter } from './health'
import { systemRouter } from './system'
import { environmentRouter } from './environment'
import { rawRouter } from './raw'
import { calibrationRouter } from './calibration'
import { waterLevelRouter } from './waterLevel'
import { pumpAlertsRouter } from './pumpAlerts'
import { runOnceRouter } from './runOnce'
import { mqttRouter } from './mqtt'
import { homekitRouter } from './homekit'
import { archivePushRouter } from './archivePush'
import { automationsRouter } from './automations'
import { databasesRouter } from './databases'
import { sleepStagesRouter } from './sleepStages'
import { curveTemplatesRouter } from './curveTemplates'
import { biometricTuningRouter } from './biometricTuning'
import { biometricShadowRouter } from './biometricShadow'
import { workshopRouter } from './workshop'

export const appRouter = router({
  healthcheck: publicProcedure
    .meta({ openapi: { method: 'GET', path: '/healthcheck', protect: false, tags: ['Health'] } })
    .input(z.object({}))
    .output(z.string())
    .query(() => 'yay!'),

  device: deviceRouter,
  base: baseRouter,
  settings: settingsRouter,
  schedules: schedulesRouter,
  biometrics: biometricsRouter,
  health: healthRouter,
  // NOTE: systemRouter uses publicProcedure — acceptable because the pod runs on an
  // isolated LAN with WAN blocked by iptables. If internet access is ever opened,
  // add auth middleware before exposing these endpoints. See GitHub issue.
  system: systemRouter,
  environment: environmentRouter,
  raw: rawRouter,
  calibration: calibrationRouter,
  waterLevel: waterLevelRouter,
  pumpAlerts: pumpAlertsRouter,
  runOnce: runOnceRouter,
  mqtt: mqttRouter,
  homekit: homekitRouter,
  archivePush: archivePushRouter,
  automations: automationsRouter,
  databases: databasesRouter,
  sleepStages: sleepStagesRouter,
  curveTemplates: curveTemplatesRouter,
  biometricTuning: biometricTuningRouter,
  biometricShadow: biometricShadowRouter,
  workshop: workshopRouter,
})

export type AppRouter = typeof appRouter
