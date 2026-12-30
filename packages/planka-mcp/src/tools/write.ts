import { Effect, Schema } from "effect"
import * as Tool from "effect/ai/Tool"
import * as Toolkit from "effect/ai/Toolkit"
import { PlankaService } from "../services/planka.js"
import { PolicyService } from "../services/policy.js"
import { summarizeCardItem, summarizeComment, summarizeTask, summarizeTaskList } from "../shapes.js"
import { PlankaToolFailure, toFailure } from "./failure.js"
import { assertCardAllowed, assertListAllowed, assertTaskListAllowed, call, resolveAgentUserId } from "./shared.js"

const cardId = Schema.String

const mapFailure = <A, E extends Parameters<typeof toFailure>[0]>(
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, PlankaToolFailure> => Effect.mapError(effect, toFailure)

const optionalText = Schema.optionalKey(Schema.NullOr(Schema.String))

export const CreateCard = Tool.make("create_card", {
  description: "Create a card in a list. `type` defaults to project. `dueDate` is ISO-8601 UTC. " +
    "Returns the compact card item. Board must be allowed by PLANKA_BOARD_IDS.",
  parameters: Schema.Struct({
    listId: Schema.String,
    name: Schema.String,
    type: Schema.optionalKey(Schema.Literals(["project", "story"])),
    description: optionalText,
    dueDate: optionalText,
    position: Schema.optionalKey(Schema.Number),
  }),
  success: Schema.Record(Schema.String, Schema.Json),
  failure: PlankaToolFailure,
  dependencies: [PlankaService, PolicyService],
})

export const UpdateCard = Tool.make("update_card", {
  description: "Update card fields: name, description, dueDate (ISO-8601 UTC), isDueCompleted, type. " +
    "Use move_card to change list/position.",
  parameters: Schema.Struct({
    cardId,
    name: Schema.optionalKey(Schema.String),
    description: optionalText,
    dueDate: optionalText,
    isDueCompleted: Schema.optionalKey(Schema.Boolean),
    type: Schema.optionalKey(Schema.Literals(["project", "story"])),
  }),
  success: Schema.Record(Schema.String, Schema.Json),
  failure: PlankaToolFailure,
  dependencies: [PlankaService, PolicyService],
})

export const MoveCard = Tool.make("move_card", {
  description: "Move a card to another list on the same board (listId + position; position is required " +
    "by Planka, use a card/list position from get_board or a large value like 65536 to append).",
  parameters: Schema.Struct({
    cardId,
    listId: Schema.String,
    position: Schema.Number,
  }),
  success: Schema.Record(Schema.String, Schema.Json),
  failure: PlankaToolFailure,
  dependencies: [PlankaService, PolicyService],
})

export const AddComment = Tool.make("add_comment", {
  description: "Add a progress comment to a card (Planka max comment size; markdown text).",
  parameters: Schema.Struct({
    cardId,
    text: Schema.String,
  }),
  success: Schema.Record(Schema.String, Schema.Json),
  failure: PlankaToolFailure,
  dependencies: [PlankaService, PolicyService],
})

export const CreateTaskList = Tool.make("create_task_list", {
  description: "Create a checklist task list on a card (position defaults to 65536).",
  parameters: Schema.Struct({
    cardId,
    name: Schema.String,
    position: Schema.optionalKey(Schema.Number),
    showOnFrontOfCard: Schema.optionalKey(Schema.Boolean),
    hideCompletedTasks: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Record(Schema.String, Schema.Json),
  failure: PlankaToolFailure,
  dependencies: [PlankaService, PolicyService],
})

export const AddTask = Tool.make("add_task", {
  description: "Add a checklist task to a task list (position defaults to 65536).",
  parameters: Schema.Struct({
    taskListId: Schema.String,
    name: Schema.String,
    position: Schema.optionalKey(Schema.Number),
  }),
  success: Schema.Record(Schema.String, Schema.Json),
  failure: PlankaToolFailure,
  dependencies: [PlankaService, PolicyService],
})

export const UpdateTask = Tool.make("update_task", {
  description: "Update a checklist task (name, isCompleted, assigneeUserId, position). `cardId` is " +
    "required for board policy enforcement and must be the task's card.",
  parameters: Schema.Struct({
    cardId,
    taskId: Schema.String,
    name: Schema.optionalKey(Schema.String),
    isCompleted: Schema.optionalKey(Schema.Boolean),
    assigneeUserId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    position: Schema.optionalKey(Schema.Number),
    taskListId: Schema.optionalKey(Schema.String),
  }),
  success: Schema.Record(Schema.String, Schema.Json),
  failure: PlankaToolFailure,
  dependencies: [PlankaService, PolicyService],
})

export const AddCardLabel = Tool.make("add_card_label", {
  description: "Attach an existing board label to a card (labelId from get_board).",
  parameters: Schema.Struct({
    cardId,
    labelId: Schema.String,
  }),
  success: Schema.Struct({ cardId: Schema.String, labelId: Schema.String }),
  failure: PlankaToolFailure,
  dependencies: [PlankaService, PolicyService],
})

export const RemoveCardLabel = Tool.make("remove_card_label", {
  description: "Remove an existing label from a card.",
  parameters: Schema.Struct({
    cardId,
    labelId: Schema.String,
  }),
  success: Schema.Struct({ cardId: Schema.String, labelId: Schema.String }),
  failure: PlankaToolFailure,
  dependencies: [PlankaService, PolicyService],
})

export const AssignCard = Tool.make("assign_card", {
  description: "Assign a user (userId) to a card.",
  parameters: Schema.Struct({
    cardId,
    userId: Schema.String,
  }),
  success: Schema.Struct({ cardId: Schema.String, userId: Schema.String }),
  failure: PlankaToolFailure,
  dependencies: [PlankaService, PolicyService],
})

export const UnassignCard = Tool.make("unassign_card", {
  description: "Unassign a user from a card.",
  parameters: Schema.Struct({
    cardId,
    userId: Schema.String,
  }),
  success: Schema.Struct({ cardId: Schema.String, userId: Schema.String }),
  failure: PlankaToolFailure,
  dependencies: [PlankaService, PolicyService],
})

export const ClaimCard = Tool.make("claim_card", {
  description: "Claim a card for the configured agent user (PLANKA_AGENT_USER_ID): assigns the agent, " +
    "optionally moves the card to listId (position defaults to 65536) and optionally adds a comment. " +
    "Convenience composite for polling/trigger workflows.",
  parameters: Schema.Struct({
    cardId,
    comment: Schema.optionalKey(Schema.String),
    listId: Schema.optionalKey(Schema.String),
    position: Schema.optionalKey(Schema.Number),
  }),
  success: Schema.Struct({
    cardId: Schema.String,
    userId: Schema.String,
    movedToListId: Schema.NullOr(Schema.String),
    commented: Schema.Boolean,
  }),
  failure: PlankaToolFailure,
  dependencies: [PlankaService, PolicyService],
})

export const writeToolkit = Toolkit.make(
  CreateCard,
  UpdateCard,
  MoveCard,
  AddComment,
  CreateTaskList,
  AddTask,
  UpdateTask,
  AddCardLabel,
  RemoveCardLabel,
  AssignCard,
  UnassignCard,
  ClaimCard,
)

export const writeHandlers = writeToolkit.toLayer({
  create_card: (params) =>
    Effect.gen(function*() {
      const service = yield* PlankaService
      const policy = yield* PolicyService
      yield* mapFailure(assertListAllowed(service, policy, params.listId))
      const body: Record<string, unknown> = {
        type: params.type ?? "project",
        name: params.name,
      }
      if (params.description !== undefined) body.description = params.description
      if (params.dueDate !== undefined) body.dueDate = params.dueDate
      if (params.position !== undefined) body.position = params.position
      const raw = yield* mapFailure(call(service, {
        method: "POST",
        path: `/lists/${params.listId}/cards`,
        body,
      }))
      return summarizeCardItem(raw)
    }),
  update_card: (params) =>
    Effect.gen(function*() {
      const service = yield* PlankaService
      const policy = yield* PolicyService
      yield* mapFailure(assertCardAllowed(service, policy, params.cardId))
      const body: Record<string, unknown> = {}
      if (params.name !== undefined) body.name = params.name
      if (params.description !== undefined) body.description = params.description
      if (params.dueDate !== undefined) body.dueDate = params.dueDate
      if (params.isDueCompleted !== undefined) body.isDueCompleted = params.isDueCompleted
      if (params.type !== undefined) body.type = params.type
      const raw = yield* mapFailure(call(service, {
        method: "PATCH",
        path: `/cards/${params.cardId}`,
        body,
      }))
      return summarizeCardItem(raw)
    }),
  move_card: (params) =>
    Effect.gen(function*() {
      const service = yield* PlankaService
      const policy = yield* PolicyService
      yield* mapFailure(assertCardAllowed(service, policy, params.cardId))
      yield* mapFailure(assertListAllowed(service, policy, params.listId))
      const raw = yield* mapFailure(call(service, {
        method: "PATCH",
        path: `/cards/${params.cardId}`,
        body: { listId: params.listId, position: params.position },
      }))
      return summarizeCardItem(raw)
    }),
  add_comment: (params) =>
    Effect.gen(function*() {
      const service = yield* PlankaService
      const policy = yield* PolicyService
      yield* mapFailure(assertCardAllowed(service, policy, params.cardId))
      const raw = yield* mapFailure(call(service, {
        method: "POST",
        path: `/cards/${params.cardId}/comments`,
        body: { text: params.text },
      }))
      return summarizeComment(raw)
    }),
  create_task_list: (params) =>
    Effect.gen(function*() {
      const service = yield* PlankaService
      const policy = yield* PolicyService
      yield* mapFailure(assertCardAllowed(service, policy, params.cardId))
      const body: Record<string, unknown> = {
        name: params.name,
        position: params.position ?? 65536,
      }
      if (params.showOnFrontOfCard !== undefined) body.showOnFrontOfCard = params.showOnFrontOfCard
      if (params.hideCompletedTasks !== undefined) body.hideCompletedTasks = params.hideCompletedTasks
      const raw = yield* mapFailure(call(service, {
        method: "POST",
        path: `/cards/${params.cardId}/task-lists`,
        body,
      }))
      return summarizeTaskList(raw)
    }),
  add_task: (params) =>
    Effect.gen(function*() {
      const service = yield* PlankaService
      const policy = yield* PolicyService
      yield* mapFailure(assertTaskListAllowed(service, policy, params.taskListId))
      const raw = yield* mapFailure(call(service, {
        method: "POST",
        path: `/task-lists/${params.taskListId}/tasks`,
        body: { name: params.name, position: params.position ?? 65536 },
      }))
      return summarizeTask(raw)
    }),
  update_task: (params) =>
    Effect.gen(function*() {
      const service = yield* PlankaService
      const policy = yield* PolicyService
      yield* mapFailure(assertCardAllowed(service, policy, params.cardId))
      if (params.taskListId !== undefined) {
        yield* mapFailure(assertTaskListAllowed(service, policy, params.taskListId))
      }
      const body: Record<string, unknown> = {}
      if (params.name !== undefined) body.name = params.name
      if (params.isCompleted !== undefined) body.isCompleted = params.isCompleted
      if (params.assigneeUserId !== undefined) body.assigneeUserId = params.assigneeUserId
      if (params.position !== undefined) body.position = params.position
      if (params.taskListId !== undefined) body.taskListId = params.taskListId
      const raw = yield* mapFailure(call(service, {
        method: "PATCH",
        path: `/tasks/${params.taskId}`,
        body,
      }))
      return summarizeTask(raw)
    }),
  add_card_label: (params) =>
    Effect.gen(function*() {
      const service = yield* PlankaService
      const policy = yield* PolicyService
      yield* mapFailure(assertCardAllowed(service, policy, params.cardId))
      yield* mapFailure(call(service, {
        method: "POST",
        path: `/cards/${params.cardId}/card-labels`,
        body: { labelId: params.labelId },
      }))
      return { cardId: params.cardId, labelId: params.labelId }
    }),
  remove_card_label: (params) =>
    Effect.gen(function*() {
      const service = yield* PlankaService
      const policy = yield* PolicyService
      yield* mapFailure(assertCardAllowed(service, policy, params.cardId))
      yield* mapFailure(call(service, {
        method: "DELETE",
        path: `/cards/${params.cardId}/card-labels/labelId:${params.labelId}`,
      }))
      return { cardId: params.cardId, labelId: params.labelId }
    }),
  assign_card: (params) =>
    Effect.gen(function*() {
      const service = yield* PlankaService
      const policy = yield* PolicyService
      yield* mapFailure(assertCardAllowed(service, policy, params.cardId))
      yield* mapFailure(call(service, {
        method: "POST",
        path: `/cards/${params.cardId}/card-memberships`,
        body: { userId: params.userId },
      }))
      return { cardId: params.cardId, userId: params.userId }
    }),
  unassign_card: (params) =>
    Effect.gen(function*() {
      const service = yield* PlankaService
      const policy = yield* PolicyService
      yield* mapFailure(assertCardAllowed(service, policy, params.cardId))
      yield* mapFailure(call(service, {
        method: "DELETE",
        path: `/cards/${params.cardId}/card-memberships/userId:${params.userId}`,
      }))
      return { cardId: params.cardId, userId: params.userId }
    }),
  claim_card: (params) =>
    Effect.gen(function*() {
      const service = yield* PlankaService
      const policy = yield* PolicyService
      const userId = yield* mapFailure(resolveAgentUserId(service, policy))
      yield* mapFailure(assertCardAllowed(service, policy, params.cardId))
      if (params.listId !== undefined) {
        yield* mapFailure(assertListAllowed(service, policy, params.listId))
      }
      yield* mapFailure(call(service, {
        method: "POST",
        path: `/cards/${params.cardId}/card-memberships`,
        body: { userId },
      }))
      if (params.listId !== undefined) {
        yield* mapFailure(call(service, {
          method: "PATCH",
          path: `/cards/${params.cardId}`,
          body: { listId: params.listId, position: params.position ?? 65536 },
        }))
      }
      if (params.comment !== undefined && params.comment.length > 0) {
        yield* mapFailure(call(service, {
          method: "POST",
          path: `/cards/${params.cardId}/comments`,
          body: { text: params.comment },
        }))
      }
      return {
        cardId: params.cardId,
        userId,
        movedToListId: params.listId ?? null,
        commented: params.comment !== undefined && params.comment.length > 0,
      }
    }),
})
