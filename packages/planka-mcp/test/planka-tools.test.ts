import { assert, describe, it } from "@effect/vitest"
import { Effect, Option } from "effect"
import * as McpProtocol from "effect/ai/McpProtocol"
import * as McpTest from "effect/ai/McpTest"
import { PlankaAuthError } from "../src/errors.js"
import { makeRegistrations } from "../src/server.js"
import type { PlankaRequest, PlankaServiceDef } from "../src/services/planka.js"
import { policyFromEnv } from "../src/services/policy.js"

const boardResponse = {
  item: { id: "b1", projectId: "p1", name: "Board", defaultView: "kanban", defaultCardType: "project" },
  included: {
    users: [
      { id: "u1", name: "Agent", username: "agent", role: "boardUser", isDeactivated: false },
      { id: "u2", name: "Owner", username: "owner", role: "admin", isDeactivated: false },
    ],
    labels: [{ id: "label1", name: "agent:t3", color: "berry-red" }],
    lists: [{ id: "l1", name: "Ready", type: "active", position: 1 }],
    cards: [
      {
        id: "c1",
        boardId: "b1",
        listId: "l1",
        type: "project",
        name: "Fix the thing",
        description: "details",
        position: 1,
        dueDate: null,
        isDueCompleted: false,
        isClosed: false,
        commentsTotal: 2,
      },
      {
        id: "c2",
        boardId: "b1",
        listId: "l1",
        type: "story",
        name: "Closed card",
        description: null,
        position: 2,
        dueDate: null,
        isDueCompleted: false,
        isClosed: true,
        commentsTotal: 0,
      },
    ],
    taskLists: [{ id: "tl1", cardId: "c1", name: "Steps", position: 1 }],
    tasks: [
      { id: "t1", taskListId: "tl1", name: "Step one", isCompleted: false, assigneeUserId: "u1", position: 1 },
    ],
    cardMemberships: [{ id: "m1", cardId: "c1", userId: "u1" }],
    cardLabels: [{ id: "cl1", cardId: "c1", labelId: "label1" }],
  },
}

const makeStub = (calls: Array<PlankaRequest>, overrides: Partial<Record<string, unknown>> = {}) => {
  const service: PlankaServiceDef = {
    apiKeyPrefix: "u-agent",
    request: (req) => {
      calls.push(req)
      const key = `${req.method} ${req.path}`
      if (overrides[key] instanceof Error) return Effect.fail(overrides[key] as any)
      if (overrides[key] !== undefined) return Effect.succeed(overrides[key])
      switch (key) {
        case "GET /projects":
          return Effect.succeed({
            items: [{ id: "p1", name: "Project", description: "d", isFavorite: true }],
            included: {
              boards: [
                { id: "b1", name: "Board", projectId: "p1" },
                { id: "b2", name: "Other", projectId: "p1" },
              ],
            },
          })
        case "GET /boards/b1":
          return Effect.succeed(boardResponse)
        case "GET /lists/l1":
          return Effect.succeed({ item: { id: "l1", boardId: "b1", name: "Ready", type: "active", position: 1 } })
        case "GET /cards/c1":
          return Effect.succeed({
            item: { id: "c1", boardId: "b1", listId: "l1", type: "project", name: "Fix the thing" },
            included: {
              users: boardResponse.included.users,
              cardMemberships: boardResponse.included.cardMemberships,
              cardLabels: boardResponse.included.cardLabels,
              taskLists: boardResponse.included.taskLists,
              tasks: boardResponse.included.tasks,
            },
          })
        case "GET /users":
          return Effect.succeed({ items: boardResponse.included.users })
        case "POST /lists/l1/cards":
          return Effect.succeed({
            item: { id: "c-new", boardId: "b1", listId: "l1", type: "project", name: "New card" },
          })
        case "PATCH /cards/c1":
          return Effect.succeed({
            item: { id: "c1", boardId: "b1", listId: "l1", type: "project", name: "Updated" },
          })
        case "POST /cards/c1/comments":
          return Effect.succeed({
            item: { id: "cm1", cardId: "c1", userId: "u-agent", text: "progress", createdAt: "t" },
          })
        case "POST /cards/c1/card-memberships":
          return Effect.succeed({ item: { id: "m2", cardId: "c1", userId: "u-agent" } })
        default:
          return Effect.fail(new PlankaAuthError({ message: `unexpected stub request ${key}` }))
      }
    },
  }
  return service
}

const defaultPolicy = policyFromEnv({
  allowedBoardIds: [],
  agentUserId: Option.some("u-agent"),
  readOnly: false,
})

const makeClient = (service: PlankaServiceDef, policy = defaultPolicy) =>
  McpTest.makeClient(makeRegistrations(service, policy), {
    protocols: [McpProtocol.v2025_11_25],
  })

const contentJson = (result: { content: unknown }): string =>
  (result.content as ReadonlyArray<{ type: string; text?: string | undefined }>)
    .map((part) => part.text ?? "")
    .join("")

describe("planka MCP tool surface", () => {
  it.effect("exposes read + write tools when writable", () =>
    Effect.gen(function*() {
      const client = yield* makeClient(makeStub([]))
      const tools = yield* client.listTools()
      const names = tools.tools.map((tool) => tool.name)
      assert.include(names, "get_board")
      assert.include(names, "claim_card")
      assert.include(names, "update_task")
      assert.notInclude(names, "delete_card")
    }))

  it.effect("hides all write tools in read-only policy", () =>
    Effect.gen(function*() {
      const policy = policyFromEnv({
        allowedBoardIds: [],
        agentUserId: Option.some("u-agent"),
        readOnly: true,
      })
      const client = yield* makeClient(makeStub([]), policy)
      const tools = yield* client.listTools()
      const names = tools.tools.map((tool) => tool.name)
      assert.include(names, "get_board")
      assert.notInclude(names, "create_card")
      assert.notInclude(names, "claim_card")
    }))

  it.effect("list_projects filters boards by PLANKA_BOARD_IDS", () =>
    Effect.gen(function*() {
      const calls: Array<PlankaRequest> = []
      const policy = policyFromEnv({
        allowedBoardIds: ["b1"],
        agentUserId: Option.none(),
        readOnly: false,
      })
      const client = yield* makeClient(makeStub(calls), policy)
      const result = yield* client.callTool({ name: "list_projects", arguments: {} })
      assert.notStrictEqual(result.isError, true)
      assert.include(contentJson(result), "Board")
      assert.notInclude(contentJson(result), "Other")
    }))

  it.effect("get_board summarizes cards, labels, assignees and tasks", () =>
    Effect.gen(function*() {
      const calls: Array<PlankaRequest> = []
      const client = yield* makeClient(makeStub(calls))
      const result = yield* client.callTool({ name: "get_board", arguments: { boardId: "b1" } })
      assert.notStrictEqual(result.isError, true)
      const text = contentJson(result)
      assert.include(text, "Fix the thing")
      assert.include(text, "agent:t3")
      assert.include(text, "Step one")
      assert.deepStrictEqual(calls.map((c) => `${c.method} ${c.path}`), ["GET /boards/b1"])
    }))

  it.effect("denies a board outside PLANKA_BOARD_IDS without calling the API", () =>
    Effect.gen(function*() {
      const calls: Array<PlankaRequest> = []
      const policy = policyFromEnv({
        allowedBoardIds: ["b1"],
        agentUserId: Option.none(),
        readOnly: false,
      })
      const client = yield* makeClient(makeStub(calls), policy)
      const result = yield* client.callTool({ name: "get_board", arguments: { boardId: "b2" } })
      assert.strictEqual(result.isError, true)
      assert.include(contentJson(result), "policy_denied")
      assert.strictEqual(calls.length, 0)
    }))

  it.effect("create_card validates the list board and sends the Planka payload", () =>
    Effect.gen(function*() {
      const calls: Array<PlankaRequest> = []
      const client = yield* makeClient(makeStub(calls))
      const result = yield* client.callTool({
        name: "create_card",
        arguments: { listId: "l1", name: "New card", description: "notes" },
      })
      assert.notStrictEqual(result.isError, true)
      assert.deepStrictEqual(calls.map((c) => `${c.method} ${c.path}`), ["GET /lists/l1", "POST /lists/l1/cards"])
      const post = calls[1]
      assert.deepStrictEqual(post?.body, { type: "project", name: "New card", description: "notes" })
    }))

  it.effect("claim_card assigns the configured agent, moves and comments", () =>
    Effect.gen(function*() {
      const calls: Array<PlankaRequest> = []
      const client = yield* makeClient(makeStub(calls))
      const result = yield* client.callTool({
        name: "claim_card",
        arguments: { cardId: "c1", listId: "l1", comment: "taking this" },
      })
      assert.notStrictEqual(result.isError, true)
      assert.include(contentJson(result), "u-agent")
      assert.deepStrictEqual(calls.map((c) => `${c.method} ${c.path}`), [
        "GET /cards/c1",
        "GET /lists/l1",
        "POST /cards/c1/card-memberships",
        "PATCH /cards/c1",
        "POST /cards/c1/comments",
      ])
    }))

  it.effect("typed API failures surface as isError auth_error", () =>
    Effect.gen(function*() {
      const calls: Array<PlankaRequest> = []
      const client = yield* makeClient(
        makeStub(calls, { "GET /boards/b1": new PlankaAuthError({ message: "bad key" }) }),
      )
      const result = yield* client.callTool({ name: "get_board", arguments: { boardId: "b1" } })
      assert.strictEqual(result.isError, true)
      assert.include(contentJson(result), "auth_error")
    }))
})
