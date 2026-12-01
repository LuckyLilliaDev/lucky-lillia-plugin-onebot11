import type { ActionHost, BaseAction } from '../protocol'
import { initActionMap as createAccountActions } from '../protocol/action'
import { HandleQuickOperation } from './go-cqhttp/QuickOperation'
import { GetEvent } from './llbot/system/GetEvent'

export function initActionMap(host: ActionHost): Map<string, BaseAction<any, unknown>> {
  const actions = createAccountActions(host)
  for (const action of [new HandleQuickOperation(host), new GetEvent(host)]) {
    for (const suffix of ['', '_async', '_rate_limited']) actions.set(action.actionName + suffix, action)
  }
  return actions
}
