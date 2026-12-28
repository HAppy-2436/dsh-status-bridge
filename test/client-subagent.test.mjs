import { test } from 'node:test'
import assert from 'node:assert/strict'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('Client 半：DSH 0.4 子智能体名称从 displayTitle / catalog / subagent 投影兜底', async () => {
  const captured = {}
  globalThis.window = {
    __ModuleLoader__: {
      load(module) { captured.module = module },
    },
    addEventListener() {},
    removeEventListener() {},
  }

  const originalFetch = globalThis.fetch
  const requests = { states: [] }
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url)
    if (target.endsWith('/client/state')) {
      requests.states.push(JSON.parse(options.body))
      return new Response(null, { status: 204 })
    }
    if (target.endsWith('/client/commands')) return new Promise(() => {})
    throw new Error(`unexpected fetch: ${target}`)
  }

  try {
    await import('../client.js')
    const module = captured.module.factory()

    const sessionStatus = new Map([
      ['session-parent', { running: true, completionUnread: false, pendingInteraction: null }],
      ['subagent-title', { running: true, completionUnread: false, pendingInteraction: null }],
      ['subagent-display', { running: true, completionUnread: false, pendingInteraction: null }],
      ['subagent-catalog', { running: true, completionUnread: false, pendingInteraction: null }],
      ['subagent-projection', { running: true, completionUnread: false, pendingInteraction: null }],
      ['subagent-unnamed', { running: true, completionUnread: false, pendingInteraction: null }],
    ])

    // DSH 0.4 的 SessionListState 形状：byId + projectionsBySession（不再有 items）。
    const byId = {
      'session-parent': {
        id: 'session-parent', title: '父会话', displayTitle: '父会话', running: true, blank: false,
        updatedAt: 10, retainedBy: { mainView: 1 },
      },
      // 有真实 title 投影时仍优先使用 title
      'subagent-title': {
        id: 'subagent-title', title: '生成的标题', displayTitle: '生成的标题', parentId: 'session-parent',
        origin: 'subagent', running: true, blank: false, updatedAt: 20,
        projectionValues: { title: '生成的标题', subagent: { mode: 'continuable', label: 'descriptor 名称', seq: 0 } },
      },
      // 标题投影为 null，只剩列表行的 displayTitle（DSH 自己用 catalog.label 算出）
      'subagent-display': {
        id: 'subagent-display', displayTitle: 'Baseline UI capture', parentId: 'session-parent',
        origin: 'subagent', running: true, blank: false, updatedAt: 30,
      },
      // displayTitle 退化成原始 id，但父会话的 subagentCatalog 带 label
      'subagent-catalog': {
        id: 'subagent-catalog', displayTitle: 'subagent-catalog', parentId: 'session-parent',
        origin: 'subagent', running: true, blank: false, updatedAt: 40,
      },
      // 没有 displayTitle / catalog，子会话自身投影带 label
      'subagent-projection': {
        id: 'subagent-projection', parentId: 'session-parent', origin: 'subagent', running: true, blank: false,
        updatedAt: 50,
        projectionValues: { subagent: { mode: 'continuable', label: '投影里的任务名', name: 'projection-task', seq: 0 } },
      },
      // 哪里都没有名称：保持空串，由 App 显示「子智能体」兜底
      'subagent-unnamed': {
        id: 'subagent-unnamed', displayTitle: 'subagent-unnamed', parentId: 'session-parent',
        origin: 'subagent', running: true, blank: false, updatedAt: 60,
      },
    }
    const projectionsBySession = {
      'session-parent': {
        state: 'ready',
        values: {
          subagentCatalog: [
            { id: 'subagent-display', label: 'Baseline UI capture', name: 'ui-baseline' },
            { id: 'subagent-catalog', label: 'Transitions audit and guard', name: 'transitions-audit' },
          ],
        },
      },
    }

    const titleRefreshes = []
    const ctx = {
      uiSession: { sessionStatus: { getSnapshot: () => sessionStatus, subscribe: () => () => {} } },
      sessions: {
        list: { getSnapshot: () => ({ byId, projectionsBySession }), subscribe: () => () => {} },
        refreshProjections: (sessionId) => { titleRefreshes.push(sessionId) },
      },
      workspaces: { list: { getSnapshot: () => ({ items: [], archivedSessionIds: [] }), subscribe: () => () => {} } },
      uiWorkspace: { openSession() {} },
      effect(fn) { fn() },
    }

    module.apply(ctx)
    await delay(30)

    const snapshot = requests.states[requests.states.length - 1]
    assert.ok(snapshot, '应推送一次快照')
    const bySubagent = new Map(snapshot.subagents.map((entry) => [entry.id, entry]))

    assert.equal(bySubagent.get('subagent-title').title, '生成的标题')
    assert.equal(bySubagent.get('subagent-display').title, 'Baseline UI capture')
    assert.equal(bySubagent.get('subagent-catalog').title, 'Transitions audit and guard')
    assert.equal(bySubagent.get('subagent-projection').title, '投影里的任务名')
    assert.equal(bySubagent.get('subagent-unnamed').title, '')

    // 有名称的子智能体不需要为 title 投影重复拉取；没名称的才尝试刷新
    assert.deepEqual(titleRefreshes, ['subagent-unnamed'])
  } finally {
    globalThis.fetch = originalFetch
    delete globalThis.window
  }
})
