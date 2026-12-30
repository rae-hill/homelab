/** Small JSON helpers + compact response summarizers for Planka API payloads. */

export type Rec = Record<string, any>

export const record = (value: unknown): Rec =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Rec) : {}

export const records = (value: unknown): Array<Rec> => Array.isArray(value) ? value.map(record) : []

export const text = (value: unknown): string | null => (typeof value === "string" ? value : null)

export const count = (value: unknown): number => (typeof value === "number" ? value : 0)

export const groupBy = <T extends Rec>(items: Array<T>, key: (item: T) => string): Map<string, Array<T>> => {
  const out = new Map<string, Array<T>>()
  for (const item of items) {
    const k = key(item)
    const bucket = out.get(k)
    if (bucket === undefined) out.set(k, [item])
    else bucket.push(item)
  }
  return out
}

export const compactUser = (u: Rec) => ({
  id: text(u.id),
  name: text(u.name),
  username: text(u.username),
  role: text(u.role),
  isDeactivated: u.isDeactivated === true,
})

export const compactLabel = (l: Rec) => ({
  id: text(l.id),
  name: text(l.name),
  color: text(l.color),
})

export const compactTask = (t: Rec) => ({
  id: text(t.id),
  taskListId: text(t.taskListId),
  name: text(t.name),
  isCompleted: t.isCompleted === true,
  assigneeUserId: text(t.assigneeUserId),
  position: count(t.position),
})

export const compactTaskList = (tl: Rec, tasks: Array<Rec>) => ({
  id: text(tl.id),
  name: text(tl.name),
  position: count(tl.position),
  showOnFrontOfCard: tl.showOnFrontOfCard === true,
  hideCompletedTasks: tl.hideCompletedTasks === true,
  tasks: tasks.map(compactTask),
})

export const compactCardSummary = (
  c: Rec,
  context: {
    readonly listsById?: Map<string, Rec>
    readonly labelsById?: Map<string, Rec>
    readonly usersById?: Map<string, Rec>
    readonly taskListsByCard?: Map<string, Array<Rec>>
    readonly tasksByTaskList?: Map<string, Array<Rec>>
    readonly cardMembershipsByCard?: Map<string, Array<Rec>>
    readonly cardLabelsByCard?: Map<string, Array<Rec>>
  },
) => {
  const cardId = text(c.id) ?? ""
  const labelIds = (context.cardLabelsByCard?.get(cardId) ?? [])
    .map((cl) => text(cl.labelId))
    .filter((id): id is string => id !== null)
  const labels = labelIds.map((id) => context.labelsById?.get(id)).filter((l): l is Rec => l !== undefined)
  const assigneeIds = (context.cardMembershipsByCard?.get(cardId) ?? [])
    .map((m) => text(m.userId))
    .filter((id): id is string => id !== null)
  const assignees = assigneeIds.map((id) => context.usersById?.get(id)).filter((u): u is Rec => u !== undefined)
  const taskLists = (context.taskListsByCard?.get(cardId) ?? []).map((tl) =>
    compactTaskList(tl, context.tasksByTaskList?.get(text(tl.id) ?? "") ?? [])
  )
  return {
    id: cardId,
    boardId: text(c.boardId),
    listId: text(c.listId),
    listName: context.listsById?.get(text(c.listId) ?? "")?.name ?? null,
    type: text(c.type),
    name: text(c.name),
    description: text(c.description),
    position: count(c.position),
    dueDate: text(c.dueDate),
    isDueCompleted: c.isDueCompleted === true,
    isClosed: c.isClosed === true,
    labels: labels.map(compactLabel),
    labelIds,
    assignees: assignees.map(compactUser),
    taskLists,
    commentsTotal: count(c.commentsTotal),
    createdAt: text(c.createdAt),
    updatedAt: text(c.updatedAt),
  }
}

export const summarizeBoard = (raw: unknown) => {
  const root = record(raw)
  const board = record(root.item)
  const included = record(root.included)
  const users = records(included.users)
  const labels = records(included.labels)
  const lists = records(included.lists)
  const cards = records(included.cards)
  const taskLists = records(included.taskLists)
  const tasks = records(included.tasks)
  const cardMemberships = records(included.cardMemberships)
  const cardLabels = records(included.cardLabels)

  const byId = (items: Array<Rec>) => new Map(items.map((item) => [text(item.id) ?? "", item]))
  const context = {
    listsById: byId(lists),
    labelsById: byId(labels),
    usersById: byId(users),
    taskListsByCard: groupBy(taskLists, (tl) => text(tl.cardId) ?? ""),
    tasksByTaskList: groupBy(tasks, (t) => text(t.taskListId) ?? ""),
    cardMembershipsByCard: groupBy(cardMemberships, (m) => text(m.cardId) ?? ""),
    cardLabelsByCard: groupBy(cardLabels, (cl) => text(cl.cardId) ?? ""),
  }
  return {
    board: {
      id: text(board.id),
      projectId: text(board.projectId),
      name: text(board.name),
      defaultView: text(board.defaultView),
      defaultCardType: text(board.defaultCardType),
    },
    lists: lists.map((l) => ({
      id: text(l.id),
      name: text(l.name),
      type: text(l.type),
      position: count(l.position),
    })),
    labels: labels.map(compactLabel),
    users: users.map(compactUser),
    cards: cards.map((c) => compactCardSummary(c, context)),
  }
}

export const summarizeCard = (raw: unknown) => {
  const root = record(raw)
  const card = record(root.item)
  const included = record(root.included)
  const users = records(included.users)
  const cardMemberships = records(included.cardMemberships)
  const cardLabels = records(included.cardLabels)
  const taskLists = records(included.taskLists)
  const tasks = records(included.tasks)
  const byId = (items: Array<Rec>) => new Map(items.map((item) => [text(item.id) ?? "", item]))
  const context = {
    usersById: byId(users),
    taskListsByCard: groupBy(taskLists, (tl) => text(tl.cardId) ?? ""),
    tasksByTaskList: groupBy(tasks, (t) => text(t.taskListId) ?? ""),
    cardMembershipsByCard: groupBy(cardMemberships, (m) => text(m.cardId) ?? ""),
    cardLabelsByCard: groupBy(cardLabels, (cl) => text(cl.cardId) ?? ""),
  }
  return compactCardSummary(card, context)
}

export const summarizeProjects = (raw: unknown) => {
  const root = record(raw)
  const included = record(root.included)
  const projects = records(root.items)
  const boards = records(included.boards)
  return {
    projects: projects.map((p) => ({
      id: text(p.id),
      name: text(p.name),
      description: text(p.description),
      isFavorite: p.isFavorite === true,
      boards: boards
        .filter((b) => text(b.projectId) === text(p.id))
        .map((b) => ({
          id: text(b.id),
          name: text(b.name),
          projectId: text(b.projectId),
        })),
    })),
  }
}

export const summarizeComments = (raw: unknown) => {
  const root = record(raw)
  const users = record(root.included).users
  const usersById = new Map(records(users).map((u) => [text(u.id) ?? "", u]))
  return {
    comments: records(root.items).map((c) => ({
      id: text(c.id),
      cardId: text(c.cardId),
      userId: text(c.userId),
      author: compactUser(usersById.get(text(c.userId) ?? "") ?? {}),
      text: text(c.text),
      createdAt: text(c.createdAt),
      updatedAt: text(c.updatedAt),
    })),
  }
}

export const summarizeActions = (raw: unknown, limit: number) => {
  const root = record(raw)
  return {
    actions: records(root.items)
      .slice(0, Math.max(1, Math.min(limit, 200)))
      .map((a) => ({
        id: text(a.id),
        boardId: text(a.boardId),
        cardId: text(a.cardId),
        userId: text(a.userId),
        type: text(a.type),
        data: a.data ?? null,
        createdAt: text(a.createdAt),
      })),
  }
}

export const summarizeUsers = (raw: unknown) => ({
  users: records(record(raw).items).map(compactUser),
})

export const summarizeList = (raw: unknown) => {
  const root = record(raw)
  const list = record(root.item)
  return {
    id: text(list.id),
    boardId: text(list.boardId),
    name: text(list.name),
    type: text(list.type),
    position: count(list.position),
  }
}

export const summarizeTaskList = (raw: unknown) => {
  const root = record(raw)
  const taskList = record(root.item)
  return compactTaskList(taskList, [])
}

export const summarizeTask = (raw: unknown) => {
  const root = record(raw)
  return compactTask(record(root.item))
}

export const summarizeCardItem = (raw: unknown) => {
  const root = record(raw)
  const card = record(root.item)
  return {
    id: text(card.id),
    boardId: text(card.boardId),
    listId: text(card.listId),
    name: text(card.name),
    description: text(card.description),
    type: text(card.type),
    position: count(card.position),
    dueDate: text(card.dueDate),
    isDueCompleted: card.isDueCompleted === true,
  }
}

export const summarizeComment = (raw: unknown) => {
  const root = record(raw)
  const comment = record(root.item)
  return {
    id: text(comment.id),
    cardId: text(comment.cardId),
    userId: text(comment.userId),
    text: text(comment.text),
    createdAt: text(comment.createdAt),
  }
}
