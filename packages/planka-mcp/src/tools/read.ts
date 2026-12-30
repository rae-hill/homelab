import { Effect, Schema } from "effect"
import * as Tool from "effect/ai/Tool"
import * as Toolkit from "effect/ai/Toolkit"
import { PlankaPolicyError } from "../errors.js"
import { PlankaService } from "../services/planka.js"
import { PolicyService } from "../services/policy.js"
import {
  record,
  summarizeActions,
  summarizeBoard,
  summarizeCard,
  summarizeComments,
  summarizeProjects,
  summarizeTaskList,
  summarizeUsers,
} from "../shapes.js"
import { PlankaToolFailure, toFailure } from "./failure.js"
import { assertBoardAllowed, assertCardAllowed, assertTaskListAllowed, call } from "./shared.js"

const JsonArray = Schema.Array(Schema.Json)
const JsonObject = Schema.Record(Schema.String, Schema.Json)

const boardId = Schema.String
const cardId = Schema.String

export const ListProjects = Tool.make("list_projects", {
  description: "List accessible Planka projects and their boards (filtered to PLANKA_BOARD_IDS when configured). " +
    "Use the returned board ids with get_board / list_cards.",
  success: Schema.Struct({ projects: JsonArray }),
  failure: PlankaToolFailure,
  dependencies: [PlankaService, PolicyService],
})

export const GetBoard = Tool.make("get_board", {
  description: "Get a compact board snapshot: lists, labels, users, and cards with assignees, labels, " +
    "checklist task lists/tasks, due dates and comment counts. Primary discovery call for ticket work.",
  parameters: Schema.Struct({ boardId }),
  success: Schema.Struct({
    board: JsonObject,
    lists: JsonArray,
    labels: JsonArray,
    users: JsonArray,
    cards: JsonArray,
  }),
  failure: PlankaToolFailure,
  dependencies: [PlankaService, PolicyService],
})

export const ListCards = Tool.make("list_cards", {
  description: "List cards on a board with optional server-side filters (listId, labelId, assigneeUserId, " +
    "text search). Returns the same compact card shape as get_board.",
  parameters: Schema.Struct({
    boardId,
    listId: Schema.optionalKey(Schema.String),
    labelId: Schema.optionalKey(Schema.String),
    assigneeUserId: Schema.optionalKey(Schema.String),
    search: Schema.optionalKey(Schema.String),
    includeClosed: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Struct({ cards: JsonArray }),
  failure: PlankaToolFailure,
  dependencies: [PlankaService, PolicyService],
})

export const GetCard = Tool.make("get_card", {
  description: "Get one card with checklist task lists/tasks, assignees, label ids, due date, " +
    "description and timestamps.",
  parameters: Schema.Struct({ cardId }),
  success: JsonObject,
  failure: PlankaToolFailure,
  dependencies: [PlankaService, PolicyService],
})

export const ListComments = Tool.make("list_comments", {
  description: "List comments (progress notes) on a card with author info.",
  parameters: Schema.Struct({ cardId }),
  success: Schema.Struct({ comments: JsonArray }),
  failure: PlankaToolFailure,
  dependencies: [PlankaService, PolicyService],
})

export const ListUsers = Tool.make("list_users", {
  description: "List Planka users (id, display name, username, role, deactivated flag) for lookup when " +
    "assigning tasks/cards.",
  success: Schema.Struct({ users: JsonArray }),
  failure: PlankaToolFailure,
  dependencies: [PlankaService],
})

export const ListBoardActions = Tool.make("list_board_actions", {
  description: "List recent activity/action events on a board (card create/move/member changes).",
  parameters: Schema.Struct({
    boardId,
    limit: Schema.optionalKey(Schema.Number),
  }),
  success: Schema.Struct({ actions: JsonArray }),
  failure: PlankaToolFailure,
  dependencies: [PlankaService, PolicyService],
})

export const ListCardActions = Tool.make("list_card_actions", {
  description: "List recent activity/action events on a card.",
  parameters: Schema.Struct({
    cardId,
    limit: Schema.optionalKey(Schema.Number),
  }),
  success: Schema.Struct({ actions: JsonArray }),
  failure: PlankaToolFailure,
  dependencies: [PlankaService, PolicyService],
})

export const GetTaskList = Tool.make("get_task_list", {
  description: "Get a card task list (checklist) and its tasks.",
  parameters: Schema.Struct({ taskListId: Schema.String }),
  success: Schema.Struct({
    id: Schema.NullOr(Schema.String),
    cardId: Schema.NullOr(Schema.String),
    name: Schema.NullOr(Schema.String),
    position: Schema.Number,
    showOnFrontOfCard: Schema.Boolean,
    hideCompletedTasks: Schema.Boolean,
    tasks: JsonArray,
  }),
  failure: PlankaToolFailure,
  dependencies: [PlankaService, PolicyService],
})

export const readToolkit = Toolkit.make(
  ListProjects,
  GetBoard,
  ListCards,
  GetCard,
  ListComments,
  ListUsers,
  ListBoardActions,
  ListCardActions,
  GetTaskList,
)

const mapFailure = <A, E extends Parameters<typeof toFailure>[0]>(
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, PlankaToolFailure> => Effect.mapError(effect, toFailure)

export const readHandlers = readToolkit.toLayer({
  list_projects: () =>
    Effect.gen(function*() {
      const service = yield* PlankaService
      const policy = yield* PolicyService
      const raw = yield* mapFailure(call(service, { method: "GET", path: "/projects" }))
      const summary = summarizeProjects(raw)
      if (policy.allowedBoardIds.length === 0) return { projects: summary.projects }
      return {
        projects: summary.projects
          .map((project) => ({
            ...project,
            boards: project.boards.filter((board) => policy.isBoardAllowed(board.id ?? "")),
          }))
          .filter((project) => project.boards.length > 0),
      }
    }),
  get_board: (params) =>
    Effect.gen(function*() {
      const service = yield* PlankaService
      const policy = yield* PolicyService
      yield* mapFailure(assertBoardAllowed(service, policy, params.boardId))
      const raw = yield* mapFailure(call(service, { method: "GET", path: `/boards/${params.boardId}` }))
      return summarizeBoard(raw)
    }),
  list_cards: (params) =>
    Effect.gen(function*() {
      const service = yield* PlankaService
      const policy = yield* PolicyService
      yield* mapFailure(assertBoardAllowed(service, policy, params.boardId))
      const raw = yield* mapFailure(call(service, { method: "GET", path: `/boards/${params.boardId}` }))
      const summary = summarizeBoard(raw)
      const needle = params.search?.trim().toLowerCase() ?? ""
      const cards = summary.cards.filter((card) => {
        if (params.listId !== undefined && card.listId !== params.listId) return false
        if (params.includeClosed !== true && card.isClosed === true) return false
        if (params.labelId !== undefined && !card.labelIds.includes(params.labelId)) return false
        if (
          params.assigneeUserId !== undefined &&
          !card.assignees.some((assignee) => assignee.id === params.assigneeUserId)
        ) return false
        if (needle.length > 0) {
          const hay = `${card.name ?? ""}\n${card.description ?? ""}`.toLowerCase()
          if (!hay.includes(needle)) return false
        }
        return true
      })
      return { cards }
    }),
  get_card: (params) =>
    Effect.gen(function*() {
      const service = yield* PlankaService
      const policy = yield* PolicyService
      const raw = yield* mapFailure(call(service, { method: "GET", path: `/cards/${params.cardId}` }))
      const boardId = record(record(raw).item).boardId
      if (typeof boardId !== "string") {
        return yield* mapFailure(
          Effect.fail(new PlankaPolicyError({ message: `card ${params.cardId} response has no boardId` })),
        )
      }
      yield* mapFailure(policy.assertBoardAllowed(boardId))
      return summarizeCard(raw)
    }),
  list_comments: (params) =>
    Effect.gen(function*() {
      const service = yield* PlankaService
      const policy = yield* PolicyService
      yield* mapFailure(assertCardAllowed(service, policy, params.cardId))
      const raw = yield* mapFailure(call(service, { method: "GET", path: `/cards/${params.cardId}/comments` }))
      return summarizeComments(raw)
    }),
  list_users: () =>
    Effect.gen(function*() {
      const service = yield* PlankaService
      const raw = yield* mapFailure(call(service, { method: "GET", path: "/users" }))
      return summarizeUsers(raw)
    }),
  list_board_actions: (params) =>
    Effect.gen(function*() {
      const service = yield* PlankaService
      const policy = yield* PolicyService
      yield* mapFailure(assertBoardAllowed(service, policy, params.boardId))
      const raw = yield* mapFailure(call(service, { method: "GET", path: `/boards/${params.boardId}/actions` }))
      return summarizeActions(raw, params.limit ?? 50)
    }),
  list_card_actions: (params) =>
    Effect.gen(function*() {
      const service = yield* PlankaService
      const policy = yield* PolicyService
      yield* mapFailure(assertCardAllowed(service, policy, params.cardId))
      const raw = yield* mapFailure(call(service, { method: "GET", path: `/cards/${params.cardId}/actions` }))
      return summarizeActions(raw, params.limit ?? 50)
    }),
  get_task_list: (params) =>
    Effect.gen(function*() {
      const service = yield* PlankaService
      const policy = yield* PolicyService
      yield* mapFailure(assertTaskListAllowed(service, policy, params.taskListId))
      const raw = yield* mapFailure(call(service, { method: "GET", path: `/task-lists/${params.taskListId}` }))
      const root = record(raw)
      const item = record(root.item)
      const tasks = Array.isArray(record(root.included).tasks) ? record(root.included).tasks : []
      return {
        ...summarizeTaskList(raw),
        cardId: typeof item.cardId === "string" ? item.cardId : null,
        tasks: tasks.map((task: unknown) => {
          const t = record(task)
          return {
            id: typeof t.id === "string" ? t.id : null,
            taskListId: typeof t.taskListId === "string" ? t.taskListId : null,
            name: typeof t.name === "string" ? t.name : null,
            isCompleted: t.isCompleted === true,
            assigneeUserId: typeof t.assigneeUserId === "string" ? t.assigneeUserId : null,
            position: typeof t.position === "number" ? t.position : 0,
          }
        }),
      }
    }),
})
