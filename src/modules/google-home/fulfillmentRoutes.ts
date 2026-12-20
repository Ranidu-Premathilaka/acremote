import { metric } from '@vercel/functions'
import {
  Router,
  type NextFunction,
  type Request,
  type Response,
} from 'express'
import { AC_DEVICE } from '../../config/index.js'
import {
  type ACAction,
  type ACStateRecord,
  toGoogleHomeDeviceState,
} from '../../shared/protocol.js'
import type {
  ACStateService,
  GoogleExecutionItem,
} from '../ac-state/stateService.js'
import type { OAuthService } from '../oauth/oauthService.js'

export interface CommandPublisher {
  publishCommand(record: ACStateRecord, actions: ACAction[]): Promise<void> | void
}

export function createFulfillmentRoutes(
  oauthService: OAuthService,
  stateService: ACStateService,
  publisher: CommandPublisher
): Router {
  const router = Router()

  const verifyBearer = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    const authHeader = req.headers.authorization
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({
        error: 'unauthorized',
        error_description: 'Missing Bearer access token',
      })
      return
    }

    const token = authHeader.slice(7).trim()
    const verified = await oauthService.verifyAccessToken(token)
    if (!verified) {
      res.status(401).json({
        error: 'unauthorized',
        error_description: 'Invalid or expired access token',
      })
      return
    }

    ;(req as Request & { userId?: string }).userId = verified.userId
    next()
  }

  router.post('/', verifyBearer, async (req: Request, res: Response) => {
    const startedAt = performance.now()
    let intentLabel = 'unknown'
    let outcome = 'success'

    try {
      const { requestId, inputs } = req.body ?? {}
      if (
        typeof requestId !== 'string' ||
        !Array.isArray(inputs) ||
        inputs.length === 0
      ) {
        outcome = 'bad_request'
        res.status(400).json({ error: 'Invalid fulfillment request format' })
        return
      }

      const input = inputs[0] ?? {}
      const intent = typeof input.intent === 'string' ? input.intent : ''

      switch (intent) {
        case 'action.devices.SYNC': {
          intentLabel = 'sync'
          const userId =
            (req as Request & { userId?: string }).userId || 'admin-primary'

          res.json({
            requestId,
            payload: {
              agentUserId: userId,
              devices: [
                {
                  id: AC_DEVICE.id,
                  type: AC_DEVICE.type,
                  traits: AC_DEVICE.traits,
                  name: {
                    defaultNames: [AC_DEVICE.name],
                    name: AC_DEVICE.name,
                    nicknames: [AC_DEVICE.name, 'AC', 'Bedroom AC'],
                  },
                  willReportState: false,
                  attributes: AC_DEVICE.attributes,
                  deviceInfo: {
                    manufacturer: 'LG Custom Remote',
                    model: 'ESP8266-WS-v2',
                    hwVersion: '1.0',
                    swVersion: '2.0',
                  },
                },
              ],
            },
          })
          return
        }

        case 'action.devices.QUERY': {
          intentLabel = 'query'
          const requestedDevices: Array<{ id?: string }> = Array.isArray(
            input.payload?.devices
          )
            ? input.payload.devices
            : []

          const record = await stateService.getRecord()
          const deviceStates: Record<string, unknown> = {}

          for (const d of requestedDevices) {
            if (!d?.id) continue
            if (d.id === AC_DEVICE.id) {
              deviceStates[d.id] = toGoogleHomeDeviceState(record.state)
            } else {
              deviceStates[d.id] = {
                status: 'ERROR',
                online: false,
                errorCode: 'deviceNotFound',
              }
            }
          }

          res.json({
            requestId,
            payload: {
              devices: deviceStates,
            },
          })
          return
        }

        case 'action.devices.EXECUTE': {
          intentLabel = 'execute'
          const commands: Array<{
            devices?: Array<{ id?: string }>
            execution?: GoogleExecutionItem[]
          }> = Array.isArray(input.payload?.commands)
            ? input.payload.commands
            : []

          const commandResults: Array<Record<string, unknown>> = []

          for (const cmd of commands) {
            const devices = Array.isArray(cmd.devices) ? cmd.devices : []
            const execution = Array.isArray(cmd.execution) ? cmd.execution : []

            const validIds: string[] = []
            const invalidIds: string[] = []
            for (const dev of devices) {
              if (!dev?.id) continue
              if (dev.id === AC_DEVICE.id) {
                validIds.push(dev.id)
              } else {
                invalidIds.push(dev.id)
              }
            }

            if (invalidIds.length > 0) {
              commandResults.push({
                ids: invalidIds,
                status: 'ERROR',
                errorCode: 'deviceNotFound',
              })
            }

            if (validIds.length > 0) {
              try {
                const result =
                  await stateService.applyGoogleHomeCommands(execution)
                if (result.changed) {
                  await publisher.publishCommand(result.record, result.actions)
                }

                commandResults.push({
                  ids: validIds,
                  status: 'SUCCESS',
                  states: toGoogleHomeDeviceState(result.record.state),
                })
              } catch (cmdErr) {
                outcome = 'command_error'
                console.error('[Fulfillment] Command execution error:', cmdErr)
                commandResults.push({
                  ids: validIds,
                  status: 'ERROR',
                  errorCode: 'functionNotSupported',
                })
              }
            }
          }

          res.json({
            requestId,
            payload: {
              commands: commandResults,
            },
          })
          return
        }

        case 'action.devices.DISCONNECT': {
          intentLabel = 'disconnect'
          res.json({})
          return
        }

        default: {
          intentLabel = 'unsupported'
          outcome = 'not_supported'
          res.status(400).json({
            requestId,
            payload: {
              errorCode: 'notSupported',
            },
          })
          return
        }
      }
    } catch (err) {
      outcome = 'error'
      console.error('[Fulfillment] Unexpected error:', err)
      res.status(500).json({
        requestId: req.body?.requestId ?? '',
        payload: {
          errorCode: 'hardError',
        },
      })
    } finally {
      metric('fulfillment.requests', 1, { intent: intentLabel, outcome })
      metric('fulfillment.duration_ms', performance.now() - startedAt, {
        intent: intentLabel,
        outcome,
      })
    }
  })

  return router
}
