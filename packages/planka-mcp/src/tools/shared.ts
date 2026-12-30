import { Effect, Option } from "effect"
import { PlankaApiError, type PlankaError, PlankaPolicyError } from "../errors.js"
import type { PlankaRequest, PlankaServiceDef } from "../services/planka.js"
import type { PolicyServiceDef } from "../services/policy.js"
import { record, records, text } from "../shapes.js"
import { toFailure } from "./failure.js"

export const call = (service: PlankaServiceDef, request: PlankaRequest): Effect.Effect<unknown, PlankaError> =>
  service.request(request)

const unexpected = (message: string): PlankaApiError => new PlankaApiError({ status: 500, message })

export const boardIdOfCard = (service: PlankaServiceDef, cardId: string): Effect.Effect<string, PlankaError> =>
  Effect.gen(function*() {
    const raw = yield* call(service, { method: "GET", path: `/cards/${cardId}` })
    const boardId = text(record(record(raw).item).boardId)
    if (boardId === null) return yield* Effect.fail(unexpected(`card ${cardId} response has no boardId`))
    return boardId
  })

export const boardIdOfList = (service: PlankaServiceDef, listId: string): Effect.Effect<string, PlankaError> =>
  Effect.gen(function*() {
    const raw = yield* call(service, { method: "GET", path: `/lists/${listId}` })
    const boardId = text(record(record(raw).item).boardId)
    if (boardId === null) return yield* Effect.fail(unexpected(`list ${listId} response has no boardId`))
    return boardId
  })

export const boardIdOfTaskList = (
  service: PlankaServiceDef,
  taskListId: string,
): Effect.Effect<string, PlankaError> =>
  Effect.gen(function*() {
    const raw = yield* call(service, { method: "GET", path: `/task-lists/${taskListId}` })
    const cardId = text(record(record(raw).item).cardId)
    if (cardId === null) return yield* Effect.fail(unexpected(`task list ${taskListId} response has no cardId`))
    return yield* boardIdOfCard(service, cardId)
  })

export const assertBoardAllowed = (
  service: PlankaServiceDef,
  policy: PolicyServiceDef,
  boardId: string,
): Effect.Effect<void, PlankaError> => Effect.mapError(policy.assertBoardAllowed(boardId), (e) => e)

export const assertCardAllowed = (
  service: PlankaServiceDef,
  policy: PolicyServiceDef,
  cardId: string,
): Effect.Effect<string, PlankaError> =>
  Effect.gen(function*() {
    const boardId = yield* boardIdOfCard(service, cardId)
    yield* policy.assertBoardAllowed(boardId)
    return boardId
  })

export const assertTaskListAllowed = (
  service: PlankaServiceDef,
  policy: PolicyServiceDef,
  taskListId: string,
): Effect.Effect<string, PlankaError> =>
  Effect.gen(function*() {
    const boardId = yield* boardIdOfTaskList(service, taskListId)
    yield* policy.assertBoardAllowed(boardId)
    return boardId
  })

export const assertListAllowed = (
  service: PlankaServiceDef,
  policy: PolicyServiceDef,
  listId: string,
): Effect.Effect<string, PlankaError> =>
  Effect.gen(function*() {
    const boardId = yield* boardIdOfList(service, listId)
    yield* policy.assertBoardAllowed(boardId)
    return boardId
  })

export const resolveAgentUserId = (
  service: PlankaServiceDef,
  policy: PolicyServiceDef,
): Effect.Effect<string, PlankaError> =>
  Effect.gen(function*() {
    if (Option.isSome(policy.agentUserId)) return policy.agentUserId.value
    if (service.apiKeyPrefix.length > 0) {
      const raw = yield* call(service, { method: "GET", path: "/users" })
      const match = records(record(raw).items).find((user) => user.apiKeyPrefix === service.apiKeyPrefix)
      const id = text(match?.id)
      if (id !== null) return id
    }
    return yield* Effect.fail(
      new PlankaPolicyError({
        message:
          "could not resolve the agent Planka user (no user matches the API key prefix); set PLANKA_AGENT_USER_ID",
      }),
    )
  })

export const failTool = (effect: Effect.Effect<unknown, PlankaError>) => effect.pipe(Effect.mapError(toFailure))
