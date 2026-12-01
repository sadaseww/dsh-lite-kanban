/**
 * 需求任务看板（dsh-lite-kanban）客户端半插件。
 *
 * 模型（B 方案）：需求先整体执行 → 完成后拆任务卡 → 任务全部完成 → review 卡审查。
 * 通过 DSH 官方槽位挂载：
 * - sidebar.panellist：侧边栏入口（图标 + 名称“需求任务看板”）；
 * - main：需求列表 + 需求详情（需求会话、任务卡三列、review 卡）。
 */

window.__ModuleLoader__.load({
  id: 'dsh-lite-kanban',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useMemo } = React

    const PANEL_ID = 'dsh-lite-kanban'
    const ROUTE = '/dsh-lite-kanban'

    const COLUMNS = [
      { id: 'pending', title: '待执行', color: '#3e63dd' },
      { id: 'running', title: '执行中', color: '#d9822b' },
      { id: 'done', title: '完成', color: '#2f9e63' },
    ]
    const PHASES = {
      pending: { label: '待启动', color: '#9aa0a6' },
      running: { label: '需求执行中', color: '#d9822b' },
      ready_to_split: { label: '待拆任务', color: '#3e63dd' },
      tasks: { label: '任务进行中', color: '#8e4ec6' },
      review_pending: { label: '待审查', color: '#8e4ec6' },
      reviewing: { label: '审查中', color: '#d9822b' },
      passed: { label: '已通过', color: '#2f9e63' },
      no_split: { label: '无需拆分', color: '#2f9e63' },
      changes_requested: { label: '需返工', color: '#dc2626' },
      rework: { label: '返工中', color: '#dc2626' },
      blocked: { label: '审查阻塞', color: '#dc2626' },
    }
    const VERDICT_LABEL = { pass: '通过', changes_requested: '需修改', blocked: '阻塞' }
    const GRANULARITY_OPTIONS = [
      { value: 'project', label: '按项目/端（前端、后端、H5 各一张）' },
      { value: 'module', label: '按模块' },
      { value: 'fine', label: '按功能点' },
      { value: 'none', label: '不拆任务（需求完成即通过）' },
    ]
    const URGENCY = {
      urgent: { label: '紧急', color: '#dc2626' },
      normal: { label: '普通', color: '#8e4ec6' },
      relaxed: { label: '轻松', color: '#3e63dd' },
    }
    const PERMISSION_OPTIONS = [
      { value: 'workspace-write', label: '工作区可写（默认）' },
      { value: 'read-only', label: '只读' },
      { value: 'danger-full-access', label: '完全访问' },
    ]
    const DEFAULT_TASK_PERMISSION = 'workspace-write'

    function permissionLabel(value) {
      return PERMISSION_OPTIONS.find(item => item.value === value)?.label || String(value ?? '')
    }

    const STYLES = `
.dlk-root {
  --dlk-bg: var(--dsw-bg, #f6f7f9);
  --dlk-panel: var(--dsw-bg-elevated, #ffffff);
  --dlk-border: var(--dsw-border, rgba(0, 0, 0, 0.12));
  --dlk-text: var(--dsw-text-primary, #1f2328);
  --dlk-muted: var(--dsw-text-secondary, #6b7280);
  --dlk-inset: var(--dsw-bg-inset, rgba(128, 128, 128, 0.08));
  height: 100%;
  min-height: 0;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 16px 16px;
  background: var(--dlk-bg);
  color: var(--dlk-text);
  font-size: 13px;
}
body[data-ds-dark-theme] .dlk-root {
  --dlk-bg: #14161a;
  --dlk-panel: #1c1f26;
  --dlk-border: rgba(255, 255, 255, 0.12);
  --dlk-text: #e6e8eb;
  --dlk-muted: #9aa0a6;
  --dlk-inset: rgba(255, 255, 255, 0.06);
}
.dlk-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.dlk-heading { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dlk-title { margin: 0; font-size: 16px; font-weight: 600; letter-spacing: 0.2px; }
.dlk-sub { font-size: 11.5px; color: var(--dlk-muted); }
.dlk-spacer { flex: 1; }
.dlk-live { display: inline-flex; align-items: center; gap: 5px; font-size: 11.5px; color: var(--dlk-muted); white-space: nowrap; }
.dlk-live-dot { width: 7px; height: 7px; border-radius: 50%; background: #9aa0a6; }
.dlk-live.is-on .dlk-live-dot { background: #2f9e63; box-shadow: 0 0 0 3px rgba(47, 158, 99, 0.16); }
.dlk-select, .dlk-input, .dlk-textarea {
  font: inherit;
  font-size: 12.5px;
  color: inherit;
  background: var(--dlk-panel);
  border: 1px solid var(--dlk-border);
  border-radius: 7px;
  padding: 6px 8px;
  color-scheme: light dark;
  box-sizing: border-box;
}
.dlk-select:focus, .dlk-input:focus, .dlk-textarea:focus { outline: 2px solid rgba(62, 99, 221, 0.45); outline-offset: 1px; }
.dlk-select option { background: var(--dlk-panel); color: var(--dlk-text); }
.dlk-btn {
  font: inherit;
  font-size: 12.5px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 7px;
  border: 1px solid var(--dlk-border);
  background: transparent;
  color: inherit;
  cursor: pointer;
  white-space: nowrap;
}
.dlk-btn:hover:not(:disabled) { border-color: rgba(62, 99, 221, 0.6); }
.dlk-btn:disabled { opacity: 0.5; cursor: default; }
.dlk-btn-primary { background: #3e63dd; border-color: #3e63dd; color: #fff; }
.dlk-btn-primary:hover:not(:disabled) { background: #3355c4; border-color: #3355c4; }
.dlk-btn-danger { color: #dc2626; border-color: rgba(220, 38, 38, 0.35); }
.dlk-btn-danger:hover:not(:disabled) { border-color: #dc2626; background: rgba(220, 38, 38, 0.08); }
.dlk-btn-sm { padding: 4px 8px; font-size: 11.5px; }
.dlk-check { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; color: var(--dlk-muted); cursor: pointer; user-select: none; }
.dlk-layout { flex: 1; min-height: 0; display: flex; gap: 12px; }
.dlk-req-list {
  flex: 0 0 272px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  overflow-y: auto;
  padding-right: 2px;
}
.dlk-req-group { display: flex; flex-direction: column; gap: 6px; }
.dlk-req-group + .dlk-req-group { margin-top: 4px; padding-top: 10px; border-top: 1px dashed var(--dlk-border); }
.dlk-req-group-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 0 2px; }
.dlk-req-group-title { font-size: 11px; font-weight: 600; color: var(--dlk-muted); letter-spacing: 0.02em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dlk-req-group-count { font-size: 10px; color: var(--dlk-muted); background: var(--dlk-inset); border-radius: 999px; padding: 0 7px; line-height: 16px; }
.dlk-req-live { color: #16a34a; }
.dlk-req-item {
  border: 1px solid var(--dlk-border);
  background: var(--dlk-panel);
  border-radius: 9px;
  padding: 10px 11px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  cursor: pointer;
  text-align: left;
  color: inherit;
  font: inherit;
}
.dlk-req-item:hover { border-color: rgba(62, 99, 221, 0.55); }
.dlk-req-item.is-active { border-color: #3e63dd; box-shadow: 0 0 0 1px rgba(62, 99, 221, 0.35); }
.dlk-req-item-title { font-size: 12.8px; font-weight: 600; line-height: 1.4; overflow-wrap: anywhere; }
.dlk-req-item-meta { display: flex; align-items: center; gap: 6px; font-size: 10.8px; color: var(--dlk-muted); flex-wrap: wrap; }
.dlk-badge { display: inline-flex; align-items: center; gap: 4px; border-radius: 999px; padding: 1px 8px; font-size: 10.5px; line-height: 16px; background: var(--dlk-inset); white-space: nowrap; }
.dlk-badge-dot { width: 6px; height: 6px; border-radius: 50%; }
.dlk-detail { flex: 1; min-width: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 12px; }
.dlk-panel { border: 1px solid var(--dlk-border); background: var(--dlk-panel); border-radius: 10px; padding: 12px 14px; }
.dlk-req-head { display: flex; align-items: flex-start; gap: 10px; flex-wrap: wrap; }
.dlk-req-title { margin: 0; font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
.dlk-req-desc { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 12.5px; line-height: 1.55; }
.dlk-meta { display: flex; gap: 10px; flex-wrap: wrap; font-size: 11.5px; color: var(--dlk-muted); align-items: center; }
.dlk-code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11px; background: var(--dlk-inset); border-radius: 5px; padding: 1px 6px; overflow-wrap: anywhere; }
.dlk-doc { margin: 8px 0 0; padding: 10px 12px; background: var(--dlk-inset); border: 1px solid var(--dlk-border); border-radius: 8px; white-space: pre-wrap; word-break: break-word; font: inherit; font-size: 12.5px; line-height: 1.6; max-height: 260px; overflow: auto; }
.dlk-doc-edit { min-height: 180px; }
.dlk-doc-fold { margin-top: 8px; }
.dlk-doc-fold summary { cursor: pointer; color: var(--dlk-muted); font-size: 12px; }
.dlk-doc-block { margin-top: 12px; }
.dlk-draft { border: 1px solid var(--dlk-border); border-radius: 8px; padding: 9px 11px; margin-top: 8px; }
.dlk-draft-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; cursor: pointer; }
.dlk-draft-toggle { font-size: 11px; color: var(--dlk-muted); width: 12px; }
.dlk-draft-sum { flex: 1 1 100%; font-size: 11.2px; color: var(--dlk-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dlk-draft.is-expanded { border-color: var(--dlk-accent, #4f8cff); }
.dlk-draft-title { font-size: 12.5px; font-weight: 600; flex: 1 1 auto; }
.dlk-draft-used { font-size: 11.5px; color: var(--dlk-muted); }
.dlk-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dlk-actions .dlk-spacer { flex: 1; }
.dlk-notice { font-size: 12px; color: #2f9e63; }
.dlk-error-text { font-size: 12px; color: #dc2626; }
.dlk-banner { border-radius: 8px; padding: 9px 11px; font-size: 12px; line-height: 1.5; background: var(--dlk-inset); color: var(--dlk-muted); }
.dlk-banner-warn { background: rgba(217, 130, 43, 0.1); color: #b56a1f; }
.dlk-search { width: 180px; }
.dlk-attn {
  color: #b56a1f; background: rgba(217, 130, 43, 0.12);
  border: 1px solid rgba(217, 130, 43, 0.28); border-radius: 999px; padding: 0 8px;
}
.dlk-section-head { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; flex-wrap: wrap; }
.dlk-section-title { font-size: 12.5px; font-weight: 600; }
.dlk-columns { display: flex; gap: 10px; align-items: stretch; }
.dlk-col {
  flex: 1 1 0;
  min-width: 168px;
  display: flex;
  flex-direction: column;
  min-height: 120px;
  background: var(--dlk-bg);
  border: 1px solid var(--dlk-border);
  border-radius: 9px;
  transition: border-color 0.12s ease, background 0.12s ease;
}
.dlk-col.is-over { border-color: #3e63dd; background: rgba(62, 99, 221, 0.06); }
.dlk-col-head { display: flex; align-items: center; gap: 7px; padding: 8px 10px 6px; }
.dlk-col-dot { width: 8px; height: 8px; border-radius: 50%; flex: 0 0 auto; }
.dlk-col-title { font-weight: 600; font-size: 12px; }
.dlk-col-count { margin-left: auto; font-size: 10.5px; color: var(--dlk-muted); background: var(--dlk-inset); border-radius: 999px; padding: 0 7px; line-height: 17px; }
.dlk-col-body { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 7px; padding: 2px 8px 9px; }
.dlk-task-card {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 8px 9px;
  border-radius: 8px;
  border: 1px solid var(--dlk-border);
  background: var(--dlk-panel);
  cursor: grab;
  transition: box-shadow 0.12s ease;
}
.dlk-task-card:hover { box-shadow: 0 3px 10px rgba(0, 0, 0, 0.12); }
.dlk-task-card:active { cursor: grabbing; }
.dlk-task-card.is-review { cursor: default; border-style: dashed; }
.dlk-task-line { display: flex; align-items: flex-start; gap: 6px; }
.dlk-task-title { flex: 1; font-size: 12.4px; line-height: 1.4; overflow-wrap: anywhere; }
.dlk-task-lock { font-size: 11px; line-height: 1.4; }
.dlk-task-card.is-expanded { cursor: pointer; box-shadow: 0 3px 10px rgba(0, 0, 0, 0.12); }
.dlk-task-detail { display: flex; flex-direction: column; gap: 5px; border-top: 1px dashed var(--dlk-border); padding-top: 6px; }
.dlk-task-doc { font-size: 10.8px; color: var(--dlk-muted); }
.dlk-task-deps { font-size: 10.8px; color: var(--dlk-muted); line-height: 1.4; }
.dlk-dep-list { display: flex; flex-direction: column; gap: 4px; max-height: 180px; overflow: auto; }
.dlk-dep-item { display: flex; align-items: center; gap: 7px; font-size: 12px; padding: 3px 5px; border-radius: 6px; }
.dlk-dep-item:hover { background: var(--dlk-inset); }
.dlk-dep-item.is-done span:nth-of-type(1) { color: var(--dlk-muted); }
.dlk-dep-item .dlk-sub { margin-left: auto; }
.dlk-split-list { display: flex; flex-direction: column; gap: 6px; max-height: 46vh; overflow: auto; }
.dlk-split-item { border: 1px solid var(--dlk-border); border-radius: 8px; padding: 7px 8px; }
.dlk-split-item.is-selected { border-color: var(--dlk-accent, #4f8cff); background: var(--dlk-inset); }
.dlk-split-row { display: flex; align-items: center; gap: 8px; }
.dlk-split-title { flex: 1; font-size: 12.4px; cursor: pointer; overflow-wrap: anywhere; }
.dlk-task-detail .dlk-btn { align-self: flex-start; }
.dlk-task-title { font-size: 12.4px; line-height: 1.4; overflow-wrap: anywhere; }
.dlk-task-desc { font-size: 11.2px; color: var(--dlk-muted); line-height: 1.4; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow-wrap: anywhere; }
.dlk-task-foot { display: flex; align-items: center; gap: 7px; font-size: 10.5px; color: var(--dlk-muted); flex-wrap: wrap; }
.dlk-urgency { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }
.dlk-urgency-dot { width: 6px; height: 6px; border-radius: 50%; }
.dlk-empty { border: 1px dashed var(--dlk-border); border-radius: 8px; padding: 12px 8px; text-align: center; color: var(--dlk-muted); font-size: 11.2px; }
.dlk-review { display: flex; flex-direction: column; gap: 8px; }
.dlk-findings { margin: 0; padding-left: 18px; font-size: 12px; line-height: 1.5; }
.dlk-toast { position: fixed; right: 18px; bottom: 18px; z-index: 10000; color: #fff; border-radius: 8px; padding: 8px 12px; font-size: 12px; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25); max-width: 420px; }
.dlk-toast.is-error { background: #b91c1c; }
.dlk-toast.is-ok { background: #1f7a4d; }
.dlk-overlay { position: fixed; inset: 0; z-index: 9999; background: rgba(0, 0, 0, 0.45); display: flex; align-items: center; justify-content: center; padding: 24px; }
.dlk-modal { width: min(580px, 94vw); max-height: 88vh; overflow: auto; background: var(--dlk-panel); color: var(--dlk-text); border: 1px solid var(--dlk-border); border-radius: 12px; box-shadow: 0 24px 60px rgba(0, 0, 0, 0.35); }
.dlk-modal-head { display: flex; align-items: center; gap: 10px; padding: 14px 16px 8px; }
.dlk-modal-head h3 { margin: 0; font-size: 15px; font-weight: 600; }
.dlk-icon-btn { margin-left: auto; border: 0; background: transparent; color: var(--dlk-muted); font-size: 20px; line-height: 1; cursor: pointer; padding: 0 4px; }
.dlk-icon-btn:hover { color: var(--dlk-text); }
.dlk-modal-body { padding: 4px 16px 16px; display: flex; flex-direction: column; gap: 12px; }
.dlk-form { display: flex; flex-direction: column; gap: 10px; }
.dlk-field { display: flex; flex-direction: column; gap: 5px; }
.dlk-field > span { font-size: 11.5px; color: var(--dlk-muted); }
.dlk-field .dlk-input, .dlk-field .dlk-select, .dlk-field .dlk-textarea { width: 100%; }
.dlk-textarea { min-height: 82px; resize: vertical; }
.dlk-row { display: flex; gap: 10px; }
.dlk-row > .dlk-field { flex: 1; }
.dlk-comments { display: flex; flex-direction: column; gap: 8px; border-top: 1px solid var(--dlk-border); padding-top: 10px; }
.dlk-comments-title { font-size: 12px; font-weight: 600; }
.dlk-comment-list { display: flex; flex-direction: column; gap: 7px; max-height: 190px; overflow-y: auto; }
.dlk-comment { background: var(--dlk-inset); border-radius: 7px; padding: 7px 9px; display: flex; flex-direction: column; gap: 3px; }
.dlk-comment-meta { font-size: 10.5px; color: var(--dlk-muted); display: flex; gap: 6px; }
.dlk-comment-body { font-size: 12px; line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere; }
.dlk-comment-empty { font-size: 11.5px; color: var(--dlk-muted); }
.dlk-comment-form { display: flex; gap: 8px; align-items: flex-end; }
.dlk-comment-form .dlk-textarea { min-height: 54px; flex: 1; }
@media (max-width: 860px) {
  .dlk-layout { flex-direction: column; }
  .dlk-req-list { flex: 0 0 auto; max-height: 210px; }
  .dlk-columns { flex-direction: column; }
}
`

    async function request(path, options) {
      const response = await fetch(ROUTE + path, options)
      let data = null
      try {
        data = await response.json()
      } catch {
        data = null
      }
      if (!response.ok || data?.ok === false) {
        const error = new Error(data?.error?.message || '请求失败（HTTP ' + response.status + '）')
        error.status = response.status
        error.code = data?.error?.code
        throw error
      }
      return data?.value
    }

    const get = path => request(path)
    const post = (path, body) => request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-liteboard-client': '1' },
      body: JSON.stringify(body ?? {}),
    })

    async function enhanceDraft(draft, model) {
      const value = await post('/enhance', { draft, model: model ?? null })
      if (typeof value?.text !== 'string' || value.text.trim().length === 0) {
        throw new Error('扩写失败：返回为空')
      }
      return value.text.trim().slice(0, 5000)
    }

    function isSingleSentence(value) {
      const text = String(value ?? '').trim()
      return text.length > 0 && text.length <= 120 && text.indexOf('\n') === -1
    }

    function fmtTime(value) {
      try {
        const date = new Date(value)
        if (Number.isNaN(date.getTime())) return String(value ?? '')
        return date.toLocaleString('zh-CN', {
          month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
        })
      } catch {
        return String(value ?? '')
      }
    }

    function modelOptionsFromCatalog(catalog) {
      const options = [{ key: '', label: '跟随默认模型', provider: '', model: '', reasoningEffort: '' }]
      const groups = Array.isArray(catalog?.groups) ? catalog.groups : []
      for (const group of groups) {
        const models = Array.isArray(group?.models) ? group.models : []
        for (const model of models) {
          if (typeof model?.id !== 'string' || typeof group?.id !== 'string') continue
          options.push({
            key: group.id + '::' + model.id,
            label: (group.name || group.id) + ' / ' + (model.name || model.id),
            provider: group.id,
            model: model.id,
            reasoningEffort: model.reasoning?.defaultEffort || '',
          })
        }
      }
      return options
    }

    function modelOptionOf(model, options) {
      if (model === null || model === undefined || options.length === 0) return ''
      return options.find(item => item.provider === model.provider && item.model === model.model)?.key || ''
    }

    function modelFromOption(key, options) {
      const found = options.find(item => item.key === key)
      if (found === undefined || found.provider === '') return null
      return {
        provider: found.provider,
        model: found.model,
        ...(found.reasoningEffort ? { reasoningEffort: found.reasoningEffort } : {}),
      }
    }

    // 已保存的模型若不在当前清单（模型下线 / 清单加载失败），用独立选项占位，
    // 避免编辑时被静默清空；提交前会拦截并要求重新选择或清空。
    const STALE_MODEL_KEY = '__dlk_stale_model__'

    function modelLabel(model, options) {
      if (model === null || model === undefined) return ''
      const found = options.find(item => item.provider === model.provider && item.model === model.model)
      return found?.label || ((model.provider || '未知') + ' / ' + (model.model || '未知'))
    }

    function modelOptionState(model, options) {
      if (model === null || model === undefined) return { key: '', staleLabel: '' }
      const found = options.find(item => item.provider === model.provider && item.model === model.model)
      if (found !== undefined) return { key: found.key, staleLabel: '' }
      return {
        key: STALE_MODEL_KEY,
        staleLabel: '已保存：' + (model.provider || '未知') + ' / ' + (model.model || '未知') + '（不在当前模型清单）',
      }
    }

    function toLocalInput(value) {
      if (!Number.isFinite(value) || value <= 0) return ''
      const date = new Date(value)
      const pad = part => String(part).padStart(2, '0')
      return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + 'T' + pad(date.getHours()) + ':' + pad(date.getMinutes())
    }

    function fromLocalInput(value) {
      const text = String(value ?? '').trim()
      if (text.length === 0) return null
      const date = new Date(text)
      return Number.isNaN(date.getTime()) ? null : date.toISOString()
    }

    let hostCtx = null

    function jumpToSession(sessionId) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return false
      try {
        const ui = hostCtx?.get?.('uiWorkspace')
        if (ui !== undefined && typeof ui.openSession === 'function') {
          ui.openSession(sessionId)
          hostCtx?.get?.('layout')?.selectPanel?.(null)
          return true
        }
        const sessions = hostCtx?.get?.('sessions')
        if (sessions !== undefined && typeof sessions.open === 'function') {
          sessions.open(sessionId)
          hostCtx?.get?.('layout')?.selectPanel?.(null)
          return true
        }
      } catch {
        // 导航失败时留在看板
      }
      return false
    }

    function useSnapshot() {
      const [state, setState] = useState(null)
      const [error, setError] = useState('')
      const [live, setLive] = useState(false)

      const refresh = useCallback(async () => {
        try {
          const value = await get('/state')
          setState(value)
          setError('')
        } catch (failure) {
          setError(failure.message)
        }
      }, [])

      useEffect(() => {
        let alive = true
        refresh()
        const source = new EventSource(ROUTE + '/events')
        source.onopen = () => {
          if (alive) setLive(true)
        }
        source.addEventListener('state', () => {
          if (alive) refresh()
        })
        source.onerror = () => {
          if (alive) setLive(false)
        }
        return () => {
          alive = false
          source.close()
        }
      }, [refresh])

      return { state, error, live, refresh }
    }

    function useBadgeCount() {
      const [count, setCount] = useState(0)
      useEffect(() => {
        let alive = true
        const load = async () => {
          try {
            const value = await get('/state')
            if (!alive) return
            const requirements = Array.isArray(value?.requirements) ? value.requirements : []
            const tasks = Array.isArray(value?.tasks) ? value.tasks : []
            const active = requirements.filter(item => item.phase !== 'passed').length
              + tasks.filter(task => task.kind === 'normal' && task.status !== 'done').length
            setCount(active)
          } catch {
            // 徽标失败静默忽略
          }
        }
        load()
        const source = new EventSource(ROUTE + '/events')
        source.addEventListener('state', load)
        source.onerror = () => {}
        return () => {
          alive = false
          source.close()
        }
      }, [])
      return count
    }

    function SidebarIcon({ size = 16, wide = false }) {
      const count = useBadgeCount()
      return h(
        'span',
        { style: { position: 'relative', display: 'inline-flex', alignItems: 'center' } },
        h(
          'svg',
          {
            width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
            strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
          },
          h('rect', { x: 2, y: 2.5, width: 12, height: 11, rx: 2 }),
          h('path', { d: 'M6 2.5v11M10 2.5v11' }),
        ),
        count > 0 && !wide
          ? h(
            'span',
            {
              style: {
                position: 'absolute', top: -5, right: -8, minWidth: 13, height: 13, padding: '0 3px',
                borderRadius: 7, background: '#3e63dd', color: '#fff', fontSize: 9, lineHeight: '13px',
                textAlign: 'center', fontVariantNumeric: 'tabular-nums', pointerEvents: 'none',
              },
              'aria-hidden': true,
            },
            count,
          )
          : null,
      )
    }

    function ModalShell({ title, onClose, children }) {
      useEffect(() => {
        const onKey = event => {
          if (event.key === 'Escape') onClose()
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [onClose])
      return h(
        'div',
        {
          className: 'dlk-overlay',
          onMouseDown: event => {
            if (event.target === event.currentTarget) onClose()
          },
        },
        h(
          'div',
          { className: 'dlk-modal', role: 'dialog', 'aria-modal': 'true' },
          h(
            'div',
            { className: 'dlk-modal-head' },
            h('h3', null, title),
            h('button', { className: 'dlk-icon-btn', onClick: onClose, 'aria-label': '关闭', type: 'button' }, '×'),
          ),
          h('div', { className: 'dlk-modal-body' }, children),
        ),
      )
    }

    function Field({ label, children }) {
      return h('label', { className: 'dlk-field' }, h('span', null, label), children)
    }

    function PhaseBadge({ phase }) {
      const meta = PHASES[phase] || PHASES.pending
      return h('span', { className: 'dlk-badge' },
        h('span', { className: 'dlk-badge-dot', style: { background: meta.color } }),
        meta.label,
      )
    }

    function ProjectSelect({ value, onChange, projects, allowEmpty = true }) {
      return h(
        'select',
        { className: 'dlk-select', value, onChange: event => onChange(event.target.value) },
        allowEmpty ? h('option', { value: '' }, '全部项目') : null,
        projects.map(project => h('option', { key: project.id, value: project.id }, project.title || project.id)),
      )
    }

    function projectTitle(projects, id) {
      const found = projects.find(project => project.id === id)
      return found?.title || id || '未归类'
    }

    function RequirementForm({ mode, requirement, projects, models, defaultProjectId, onClose, onSaved, onError }) {
      const modelOptions = Array.isArray(models) ? models : [{ key: '', label: '跟随默认模型', provider: '', model: '' }]
      const [title, setTitle] = useState(requirement?.title || '')
      const [description, setDescription] = useState(requirement?.description || '')
      const [document, setDocument] = useState(requirement?.document || '')
      const [projectId, setProjectId] = useState(requirement?.projectId || defaultProjectId || '')
      const [granularity, setGranularity] = useState(requirement?.granularity || 'project')
      const [urgency, setUrgency] = useState('normal')
      const [modelKey, setModelKey] = useState(modelOptionOf(requirement?.model, modelOptions))
      const taskModelState = modelOptionState(requirement?.taskModel, modelOptions)
      const reviewModelState = modelOptionState(requirement?.reviewModel, modelOptions)
      const [taskModelKey, setTaskModelKey] = useState(taskModelState.key)
      const [reviewModelKey, setReviewModelKey] = useState(reviewModelState.key)
      const [autoStart, setAutoStart] = useState(requirement?.autoStart === true)
      const [permission, setPermission] = useState(requirement?.permission || DEFAULT_TASK_PERMISSION)
      const [createBranch, setCreateBranch] = useState(requirement?.createBranch === true)
      const [scheduleAt, setScheduleAt] = useState(toLocalInput(requirement?.scheduleAt))
      const [busy, setBusy] = useState(false)
      const [enhancing, setEnhancing] = useState(false)
      const [autoEnhance, setAutoEnhance] = useState(mode === 'create')
      const [error, setError] = useState('')

      const runEnhance = async () => {
        if (enhancing || busy) return
        const draft = description.trim() || title.trim()
        if (draft.length === 0) {
          setError('先写一句需求说明或标题，再扩写')
          return
        }
        setEnhancing(true)
        setError('')
        try {
          const text = await enhanceDraft(draft, modelFromOption(modelKey, modelOptions))
          setDescription(text)
        } catch (failure) {
          setError(failure.message)
        } finally {
          setEnhancing(false)
        }
      }

      const renderModelSelect = (value, onChange, state) => h(
        'select',
        { className: 'dlk-select', value, onChange: event => onChange(event.target.value) },
        [
          h('option', { key: 'empty', value: '' }, '未指定（按默认继承）'),
          ...modelOptions
            .filter(option => option.key !== '')
            .map(option => h('option', { key: option.key, value: option.key }, option.label)),
          state.staleLabel === ''
            ? null
            : h('option', { key: STALE_MODEL_KEY, value: STALE_MODEL_KEY }, state.staleLabel),
        ],
      )

      const modelSelectionError = (key, label) => {
        if (key === '') return ''
        if (key === STALE_MODEL_KEY) return label + '已不在当前模型清单中，请重新选择或留空'
        if (!modelOptions.some(option => option.key === key)) return label + '不在当前可选模型清单中，请重新选择或留空'
        return ''
      }

      const submit = async event => {
        event.preventDefault()
        if (busy) return
        if (title.trim().length === 0) {
          setError('请填写需求标题')
          return
        }
        if (projectId === '') {
          setError('请选择项目')
          return
        }
        const taskModelError = modelSelectionError(taskModelKey, '任务卡模型')
        if (taskModelError !== '') {
          setError(taskModelError)
          return
        }
        const reviewModelError = modelSelectionError(reviewModelKey, 'review 卡模型')
        if (reviewModelError !== '') {
          setError(reviewModelError)
          return
        }
        setBusy(true)
        setError('')
        try {
          let finalDescription = description
          if (mode === 'create' && autoEnhance) {
            const draft = description.trim() || title.trim()
            if (isSingleSentence(draft)) {
              try {
                finalDescription = await enhanceDraft(draft, modelFromOption(modelKey, modelOptions))
                setDescription(finalDescription)
              } catch {
                // 扩写失败时按原文创建，不阻塞
              }
            }
          }
          const scheduleIso = fromLocalInput(scheduleAt)
          const payload = {
            title: title.trim(),
            description: finalDescription,
            document,
            projectId,
            granularity,
            urgency,
            model: modelFromOption(modelKey, modelOptions),
            taskModel: modelFromOption(taskModelKey, modelOptions),
            reviewModel: modelFromOption(reviewModelKey, modelOptions),
            permission,
            autoStart,
            scheduleAt: scheduleIso,
          }
          if (mode === 'create') {
            payload.createBranch = createBranch
            await post('/requirements', payload)
          } else {
            payload.ifVersion = requirement.version
            await post('/requirements/' + encodeURIComponent(requirement.id) + '/update', payload)
          }
          onSaved()
        } catch (failure) {
          setError(failure.message)
          if (typeof onError === 'function') onError(failure)
        } finally {
          setBusy(false)
        }
      }

      return h(
        ModalShell,
        { title: mode === 'create' ? '新建需求' : '编辑需求', onClose },
        h(
          'form',
          { className: 'dlk-form', onSubmit: submit },
          h(Field, { label: '标题' }, h('input', {
            className: 'dlk-input', value: title, maxLength: 200, autoFocus: true,
            placeholder: '这次要做什么需求？', onChange: event => setTitle(event.target.value),
          })),
          h(Field, { label: '需求说明' },
            h('div', { className: 'dlk-row' },
              mode === 'create'
                ? h('label', { className: 'dlk-check' },
                  h('input', {
                    type: 'checkbox', checked: autoEnhance,
                    onChange: event => setAutoEnhance(event.target.checked),
                  }),
                  '单句自动扩写',
                )
                : null,
              h('button', {
                type: 'button', className: 'dlk-btn dlk-btn-sm',
                disabled: enhancing || busy, onClick: runEnhance,
                title: '用看板内置扩写（当前选择的模型或默认模型）把一句话扩写成更完整的需求说明',
              }, enhancing ? '扩写中…' : 'AI 扩写'),
            ),
            h('textarea', {
              className: 'dlk-textarea', value: description, maxLength: 5000,
              placeholder: '背景、目标、验收标准。创建后会立即唤起需求会话先整体执行。',
              onChange: event => setDescription(event.target.value),
            })),
          h(Field, { label: '需求文档' }, h('textarea', {
            className: 'dlk-textarea dlk-doc-edit', value: document, maxLength: 20000,
            placeholder: '可选。需求会话讨论稳定后把最终需求文档写在这里，拆任务卡会以它为依据。',
            onChange: event => setDocument(event.target.value),
          })),
          h(
            'div',
            { className: 'dlk-row' },
            h(Field, { label: '项目' }, h(
              'select',
              {
                className: 'dlk-select', value: projectId,
                disabled: mode === 'edit' && requirement?.phase !== 'ready_to_split' && requirement?.phase !== 'pending' && requirement?.phase !== 'running',
                onChange: event => setProjectId(event.target.value),
              },
              h('option', { value: '' }, '请选择项目'),
              projects.map(project => h('option', { key: project.id, value: project.id }, project.title || project.id)),
            )),
            mode === 'create'
              ? h(Field, { label: '紧急度' }, h(
                'select',
                { className: 'dlk-select', value: urgency, onChange: event => setUrgency(event.target.value) },
                h('option', { value: 'urgent' }, '紧急'),
                h('option', { value: 'normal' }, '普通'),
                h('option', { value: 'relaxed' }, '轻松'),
              ))
              : null,
          ),
          h(Field, { label: '需求模型' }, h(
            'select',
            { className: 'dlk-select', value: modelKey, onChange: event => setModelKey(event.target.value) },
            modelOptions.map(option => h('option', { key: option.key, value: option.key }, option.label)),
          )),
          h('div', { className: 'dlk-field' },
            h('span', null, '模型选择（选填）'),
            h('div', { className: 'dlk-row' },
              h(Field, { label: '任务卡模型' }, renderModelSelect(taskModelKey, setTaskModelKey, taskModelState)),
              h(Field, { label: 'review 卡模型' }, renderModelSelect(reviewModelKey, setReviewModelKey, reviewModelState)),
            ),
            h('span', { className: 'dlk-sub' },
              '均留空则按默认继承：任务卡模型用于未单独指定模型的任务卡；review 卡模型用于自动生成的审查卡。'),
          ),
          h(Field, { label: '任务拆分粒度' }, h(
            'select',
            { className: 'dlk-select', value: granularity, onChange: event => setGranularity(event.target.value) },
            GRANULARITY_OPTIONS.map(option => h('option', { key: option.value, value: option.value }, option.label)),
          )),
          h(Field, { label: '任务会话权限' },
            h('select', {
              className: 'dlk-select', value: permission,
              onChange: event => setPermission(event.target.value),
            }, PERMISSION_OPTIONS.map(option => h('option', { key: option.value, value: option.value }, option.label))),
            h('span', { className: 'dlk-sub' },
              '仅影响之后启动的任务会话；任务卡可单独覆盖。工作区可写不允许越出项目目录，完全访问请仅在明确需要时选择。'),
          ),
          h(
            'div',
            { className: 'dlk-row dlk-row-wrap' },
            mode === 'create'
              ? h('label', { className: 'dlk-check' },
                h('input', {
                  type: 'checkbox', checked: createBranch,
                  onChange: event => setCreateBranch(event.target.checked),
                }),
                '创建新分支与工作树',
              )
              : (requirement?.branch
                ? h('span', { className: 'dlk-sub' }, '分支：' + requirement.branch)
                : null),
            h('label', { className: 'dlk-check' },
              h('input', {
                type: 'checkbox', checked: autoStart,
                onChange: event => setAutoStart(event.target.checked),
              }),
              '拆卡后自动开始任务',
            ),
          ),
          h(Field, { label: '定时执行' }, h('input', {
            className: 'dlk-input', type: 'datetime-local', value: scheduleAt,
            onChange: event => setScheduleAt(event.target.value),
          })),
          error ? h('div', { className: 'dlk-error-text' }, error) : null,
          h(
            'div',
            { className: 'dlk-actions' },
            h('span', { className: 'dlk-spacer' }),
            h('button', { type: 'button', className: 'dlk-btn', onClick: onClose }, '取消'),
            h('button', { type: 'submit', className: 'dlk-btn dlk-btn-primary', disabled: busy || enhancing },
              busy ? '保存中…' : enhancing ? '扩写中…' : mode === 'create' ? (scheduleAt ? '创建并定时启动' : '创建并唤起会话') : '保存'),
          ),
        ),
      )
    }

    function TaskCreateForm({ requirement, projects, models, initialDraft, onClose, onSaved, onError }) {
      const modelOptions = Array.isArray(models) ? models : [{ key: '', label: '继承需求模型', provider: '', model: '' }]
      const drafts = Array.isArray(requirement.taskDrafts) ? requirement.taskDrafts : []
      const [draftId, setDraftId] = useState(initialDraft?.id || '')
      const [title, setTitle] = useState(initialDraft?.title || '')
      const [description, setDescription] = useState(initialDraft?.description || '')
      const [document, setDocument] = useState(initialDraft?.document || '')
      const [projectId, setProjectId] = useState(initialDraft?.projectId || requirement.projectId || '')
      const [urgency, setUrgency] = useState('normal')
      const [permission, setPermission] = useState(requirement.permission || DEFAULT_TASK_PERMISSION)
      const [modelKey, setModelKey] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')

      const pickDraft = id => {
        setDraftId(id)
        const draft = drafts.find(item => item.id === id)
        if (draft === undefined) return
        setTitle(draft.title || '')
        setDescription(draft.description || '')
        setDocument(draft.document || '')
        if (draft.projectId) setProjectId(draft.projectId)
      }

      const submit = async event => {
        event.preventDefault()
        if (busy) return
        if (title.trim().length === 0) {
          setError('请填写任务标题')
          return
        }
        setBusy(true)
        setError('')
        try {
          await post('/tasks', {
            requirementId: requirement.id,
            ...(draftId ? { draftId } : {}),
            title: title.trim(), description, document, urgency,
            projectId,
            permission,
            model: modelFromOption(modelKey, modelOptions),
          })
          onSaved()
        } catch (failure) {
          setError(failure.message)
          if (typeof onError === 'function') onError(failure)
        } finally {
          setBusy(false)
        }
      }

      return h(
        ModalShell,
        { title: '拆一张任务卡', onClose },
        h(
          'form',
          { className: 'dlk-form', onSubmit: submit },
          h('div', { className: 'dlk-sub' }, '需求：' + requirement.title),
          requirement.document
            ? h('details', { className: 'dlk-doc-fold' },
              h('summary', null, '需求文档（拆卡依据）'),
              h('pre', { className: 'dlk-doc' }, String(requirement.document).slice(0, 3000)))
            : null,
          drafts.length > 0
            ? h(Field, { label: '从需求拆卡草稿选择' }, h(
              'select',
              {
                className: 'dlk-select', value: draftId,
                onChange: event => pickDraft(event.target.value),
              },
              h('option', { value: '' }, '不选择，手动填写'),
              drafts.map(draft => h('option', { key: draft.id, value: draft.id, disabled: false }, draft.title)),
            ))
            : null,
          h(Field, { label: '任务标题' }, h('input', {
            className: 'dlk-input', value: title, maxLength: 200, autoFocus: true,
            placeholder: '这张卡要完成什么？', onChange: event => setTitle(event.target.value),
          })),
          h(Field, { label: '任务说明' }, h('textarea', {
            className: 'dlk-textarea', value: description, maxLength: 5000,
            placeholder: '执行范围、验收标准（可选）', onChange: event => setDescription(event.target.value),
          })),
          h(Field, { label: '任务文档（可直接领取执行的内容）' }, h('textarea', {
            className: 'dlk-textarea dlk-doc-edit', value: document, maxLength: 20000,
            placeholder: '把这张卡要做什么、怎么做、完成标准写清楚；任务会话会读取它，也可由会话继续补充',
            onChange: event => setDocument(event.target.value),
          })),
          h(Field, { label: '所属项目' }, h(
            'select',
            { className: 'dlk-select', value: projectId, onChange: event => setProjectId(event.target.value) },
            projects.map(project => h('option', { key: project.id, value: project.id }, project.title || project.id)),
            projectId === '' ? h('option', { value: '' }, '请选择项目') : null,
          )),
          h(Field, { label: '紧急度' }, h(
            'select',
            { className: 'dlk-select', value: urgency, onChange: event => setUrgency(event.target.value) },
            h('option', { value: 'urgent' }, '紧急'),
            h('option', { value: 'normal' }, '普通'),
            h('option', { value: 'relaxed' }, '轻松'),
          )),
          h(Field, { label: '任务会话权限' }, h(
            'select',
            { className: 'dlk-select', value: permission, onChange: event => setPermission(event.target.value) },
            PERMISSION_OPTIONS.map(option => h('option', { key: option.value, value: option.value }, option.label)),
          )),
          h(Field, { label: '任务模型' }, h(
            'select',
            { className: 'dlk-select', value: modelKey, onChange: event => setModelKey(event.target.value) },
            modelOptions.map(option => h('option', { key: option.key, value: option.key }, option.key === '' ? '继承需求模型' : option.label)),
          )),
          error ? h('div', { className: 'dlk-error-text' }, error) : null,
          h(
            'div',
            { className: 'dlk-actions' },
            h('span', { className: 'dlk-spacer' }),
            h('button', { type: 'button', className: 'dlk-btn', onClick: onClose }, '取消'),
            h('button', { type: 'submit', className: 'dlk-btn dlk-btn-primary', disabled: busy }, busy ? '创建中…' : '创建任务卡'),
          ),
        ),
      )
    }

    function Comments({ task, busy, onAdd }) {
      const [body, setBody] = useState('')
      const comments = Array.isArray(task.comments) ? task.comments : []
      const submit = event => {
        event.preventDefault()
        if (body.trim().length === 0) return
        onAdd(body.trim(), () => setBody(''))
      }
      return h(
        'div',
        { className: 'dlk-comments' },
        h('div', { className: 'dlk-comments-title' }, '评论 · ' + comments.length),
        h(
          'div',
          { className: 'dlk-comment-list' },
          comments.length === 0
            ? h('div', { className: 'dlk-comment-empty' }, '还没有评论')
            : comments.map(item => h(
              'div',
              { key: item.id, className: 'dlk-comment' },
              h('div', { className: 'dlk-comment-meta' },
                h('span', null, item.author === 'agent' ? 'Agent' : item.author === 'system' ? '系统' : '我'),
                h('span', null, fmtTime(item.createdAt)),
              ),
              h('div', { className: 'dlk-comment-body' }, item.body),
            )),
        ),
        h(
          'form',
          { className: 'dlk-comment-form', onSubmit: submit },
          h('textarea', {
            className: 'dlk-textarea', value: body, maxLength: 4000,
            placeholder: '写一条评论…', onChange: event => setBody(event.target.value),
          }),
          h('button', { type: 'submit', className: 'dlk-btn', disabled: busy || body.trim().length === 0 }, '评论'),
        ),
      )
    }

    function TaskDetail({ task, requirement, projects, models, siblings, onClose, refresh, onError, onToast }) {
      const modelOptions = Array.isArray(models) ? models : [{ key: '', label: '继承需求模型', provider: '', model: '' }]
      const [title, setTitle] = useState(task.title)
      const [description, setDescription] = useState(task.description || '')
      const [document, setDocument] = useState(task.document || '')
      const [urgency, setUrgency] = useState(task.urgency || 'normal')
      const [projectId, setProjectId] = useState(task.projectId || requirement?.projectId || '')
      const [blockedBy, setBlockedBy] = useState(Array.isArray(task.blockedBy) ? task.blockedBy : [])
      const [permission, setPermission] = useState(task.permission || requirement?.permission || DEFAULT_TASK_PERMISSION)
      const [modelKey, setModelKey] = useState(modelOptionOf(task.model, modelOptions))
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState('')
      const [error, setError] = useState('')

      useEffect(() => {
        setTitle(task.title)
        setDescription(task.description || '')
        setDocument(task.document || '')
        setUrgency(task.urgency || 'normal')
        setProjectId(task.projectId || requirement?.projectId || '')
        setBlockedBy(Array.isArray(task.blockedBy) ? task.blockedBy : [])
        setPermission(task.permission || requirement?.permission || DEFAULT_TASK_PERMISSION)
        setModelKey(modelOptionOf(task.model, modelOptions))
      }, [task.id, task.version])

      const dependencyTasks = (siblings ?? []).filter(item => item.id !== task.id && item.kind === 'normal')
      const pendingDependencies = blockedBy
        .map(id => dependencyTasks.find(item => item.id === id))
        .filter(item => item !== undefined && item.status !== 'done')

      const run = async (action, successText) => {
        setBusy(true)
        setError('')
        setNotice('')
        try {
          await action()
          setNotice(successText)
          await refresh()
        } catch (failure) {
          setError(failure.message)
          if (typeof onError === 'function') onError(failure)
        } finally {
          setBusy(false)
        }
      }

      const save = event => {
        event.preventDefault()
        if (title.trim().length === 0) {
          setError('标题不能为空')
          return
        }
        run(() => post('/tasks/' + encodeURIComponent(task.id) + '/update', {
          title: title.trim(), description, document, urgency, blockedBy, projectId,
          permission,
          model: modelFromOption(modelKey, modelOptions), ifVersion: task.version,
        }), '已保存')
      }

      const remove = () => {
        if (!window.confirm('删除任务卡「' + task.title + '」？')) return
        run(async () => {
          await post('/tasks/' + encodeURIComponent(task.id) + '/delete', { ifVersion: task.version })
          onClose()
        }, '已删除')
      }

      const reopen = () => {
        const reason = window.prompt('填写重开原因（会写入评论）')
        if (reason === null || reason.trim().length === 0) return
        run(() => post('/tasks/' + encodeURIComponent(task.id) + '/reopen', {
          ifVersion: task.version, reason: reason.trim(),
        }), '已重开，等待执行')
      }

      const addComment = (body, done) => {
        run(async () => {
          await post('/tasks/' + encodeURIComponent(task.id) + '/comment', { body })
          if (typeof done === 'function') done()
        }, '评论已添加')
      }

      return h(
        ModalShell,
        { title: '任务卡', onClose },
        h(
          'form',
          { className: 'dlk-form', onSubmit: save },
          h('div', { className: 'dlk-meta' },
            h('span', null, '所属需求 ' + task.requirementId),
            h('span', null, '状态 ' + (COLUMNS.find(column => column.id === task.status)?.title || task.status)),
            task.sessionId
              ? h('span', null,
                h('code', { className: 'dlk-code' }, task.sessionId),
                ' ',
                h('button', {
                  type: 'button', className: 'dlk-btn dlk-btn-sm',
                  onClick: () => jumpToSession(task.sessionId),
                }, '打开任务会话'))
              : h('span', null, '尚无会话'),
            requirement?.sessionId
              ? h('span', null,
                h('button', {
                  type: 'button', className: 'dlk-btn dlk-btn-sm',
                  onClick: () => jumpToSession(requirement.sessionId),
                  title: '任务完成后需要调整时，到需求会话提出，调整内容会直接发送回本任务会话',
                }, '去需求会话'))
              : null,
          ),
          task.sessionError ? h('div', { className: 'dlk-error-text' }, '会话错误：' + task.sessionError) : null,
          task.needsAttention
            ? h('div', { className: 'dlk-banner dlk-banner-warn', style: { marginTop: 8 } },
              '需确认：' + task.needsAttention.reason + (task.sessionError ? '；可点「开始执行」重跑或手动标记完成。' : '。'))
            : null,
          task.status === 'done'
            ? h('div', { className: 'dlk-banner', style: { marginTop: 8 } },
              '需要调整？到需求会话提出调整内容，它会直接发送到本任务会话并重开此卡。')
            : null,
          h(Field, { label: '标题' }, h('input', {
            className: 'dlk-input', value: title, maxLength: 200, onChange: event => setTitle(event.target.value),
          })),
          h(Field, { label: '任务说明' }, h('textarea', {
            className: 'dlk-textarea', value: description, maxLength: 5000,
            onChange: event => setDescription(event.target.value),
          })),
          h(Field, { label: '任务文档' }, h('textarea', {
            className: 'dlk-textarea dlk-doc-edit', value: document, maxLength: 20000,
            placeholder: '可直接领取执行的内容；任务会话也会读写它',
            onChange: event => setDocument(event.target.value),
          })),
          h(Field, { label: '紧急度' }, h(
            'select',
            { className: 'dlk-select', value: urgency, onChange: event => setUrgency(event.target.value) },
            h('option', { value: 'urgent' }, '紧急'),
            h('option', { value: 'normal' }, '普通'),
            h('option', { value: 'relaxed' }, '轻松'),
          )),
          h(Field, { label: '任务会话权限' }, h(
            'select',
            {
              className: 'dlk-select', value: permission,
              disabled: task.status !== 'pending',
              onChange: event => setPermission(event.target.value),
            },
            PERMISSION_OPTIONS.map(option => h('option', { key: option.value, value: option.value }, option.label)),
          )),
          h(Field, { label: '所属项目' }, h(
            'select',
            {
              className: 'dlk-select', value: projectId,
              disabled: task.status !== 'pending',
              onChange: event => setProjectId(event.target.value),
            },
            projects.map(project => h('option', { key: project.id, value: project.id }, project.title || project.id)),
          )),
          h(Field, { label: '任务模型' }, h(
            'select',
            { className: 'dlk-select', value: modelKey, onChange: event => setModelKey(event.target.value) },
            modelOptions.map(option => h('option', { key: option.key, value: option.key }, option.key === '' ? '继承需求模型' : option.label)),
          )),
          h(Field, { label: '前置任务（未全部完成时不允许执行）' },
            dependencyTasks.length === 0
              ? h('div', { className: 'dlk-sub' }, '同需求下还没有其他任务卡')
              : h(
                'div',
                { className: 'dlk-dep-list' },
                dependencyTasks.map(item => h(
                  'label',
                  { key: item.id, className: 'dlk-dep-item' + (item.status === 'done' ? ' is-done' : '') },
                  h('input', {
                    type: 'checkbox',
                    checked: blockedBy.includes(item.id),
                    onChange: event => setBlockedBy(current => (
                      event.target.checked
                        ? [...new Set([...current, item.id])]
                        : current.filter(id => id !== item.id)
                    )),
                  }),
                  h('span', null, item.title),
                  h('span', { className: 'dlk-sub' }, item.status === 'done' ? '已完成' : '未完成'),
                )),
              )),
          pendingDependencies.length > 0
            ? h('div', { className: 'dlk-banner' }, '前置任务未完成，暂不能开始执行：' + pendingDependencies.map(item => item.title).join('、'))
            : null,
          error ? h('div', { className: 'dlk-error-text' }, error) : null,
          notice ? h('div', { className: 'dlk-notice' }, notice) : null,
          h(
            'div',
            { className: 'dlk-actions' },
            task.status === 'pending'
              ? h('button', {
                type: 'button', className: 'dlk-btn dlk-btn-primary',
                disabled: busy || pendingDependencies.length > 0,
                title: pendingDependencies.length > 0 ? '前置任务未完成' : '创建任务会话并开始执行',
                onClick: () => run(() => post('/tasks/' + encodeURIComponent(task.id) + '/start', {}), '已开始执行'),
              }, '开始执行')
              : null,
            task.status === 'running'
              ? h('button', {
                type: 'button', className: 'dlk-btn dlk-btn-primary', disabled: busy,
                onClick: () => run(() => post('/tasks/' + encodeURIComponent(task.id) + '/complete', { ifVersion: task.version }), '已标记完成'),
              }, '标记完成')
              : null,
            task.status === 'done'
              ? h('button', { type: 'button', className: 'dlk-btn', disabled: busy, onClick: reopen }, '重开')
              : null,
            h('span', { className: 'dlk-spacer' }),
            h('span', { className: 'dlk-sub' }, 'v' + task.version),
            h('button', { type: 'button', className: 'dlk-btn dlk-btn-danger', onClick: remove, disabled: busy }, '删除'),
            h('button', { type: 'button', className: 'dlk-btn', onClick: onClose }, '关闭'),
            h('button', { type: 'submit', className: 'dlk-btn dlk-btn-primary', disabled: busy }, busy ? '保存中…' : '保存'),
          ),
        ),
        h(Comments, { task, busy, onAdd: addComment }),
      )
    }

    function ReviewDialog({ requirement, onClose, refresh, onError }) {
      const [verdict, setVerdict] = useState('pass')
      const [summary, setSummary] = useState('')
      const [findings, setFindings] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')

      const submit = async event => {
        event.preventDefault()
        setBusy(true)
        setError('')
        try {
          await post('/requirements/' + encodeURIComponent(requirement.id) + '/review', {
            verdict,
            summary,
            findings: findings.split('\n').map(item => item.trim()).filter(Boolean),
          })
          await refresh()
          onClose()
        } catch (failure) {
          setError(failure.message)
          if (typeof onError === 'function') onError(failure)
        } finally {
          setBusy(false)
        }
      }

      return h(
        ModalShell,
        { title: '提交审查结论', onClose },
        h(
          'form',
          { className: 'dlk-form', onSubmit: submit },
          h('div', { className: 'dlk-sub' }, '需求：' + requirement.title),
          h(Field, { label: '结论' }, h(
            'select',
            { className: 'dlk-select', value: verdict, onChange: event => setVerdict(event.target.value) },
            h('option', { value: 'pass' }, '通过'),
            h('option', { value: 'changes_requested' }, '需修改'),
            h('option', { value: 'blocked' }, '阻塞'),
          )),
          h(Field, { label: '摘要' }, h('textarea', {
            className: 'dlk-textarea', value: summary, maxLength: 5000,
            placeholder: '审查结论摘要', onChange: event => setSummary(event.target.value),
          })),
          h(Field, { label: '发现项（每行一条）' }, h('textarea', {
            className: 'dlk-textarea', value: findings,
            placeholder: '例如：任务卡 A 缺少测试', onChange: event => setFindings(event.target.value),
          })),
          error ? h('div', { className: 'dlk-error-text' }, error) : null,
          h(
            'div',
            { className: 'dlk-actions' },
            h('span', { className: 'dlk-spacer' }),
            h('button', { type: 'button', className: 'dlk-btn', onClick: onClose }, '取消'),
            h('button', { type: 'submit', className: 'dlk-btn dlk-btn-primary', disabled: busy }, busy ? '提交中…' : '提交结论'),
          ),
        ),
      )
    }

    function ReviewSection({ requirement, review, normal, refresh, onError }) {
      const [showDialog, setShowDialog] = useState(false)
      const allDone = normal.length > 0 && normal.every(task => task.status === 'done')
      const last = requirement.latestReview
      const alreadyPassed = last?.verdict === 'pass' && last.epoch >= requirement.completionEpoch
      const canStart = requirement.status === 'done' && allDone && review?.status !== 'running' && !alreadyPassed
      const [busy, setBusy] = useState(false)

      const start = async () => {
        setBusy(true)
        try {
          await post('/requirements/' + encodeURIComponent(requirement.id) + '/review-start', {})
          await refresh()
        } catch (failure) {
          if (typeof onError === 'function') onError(failure)
        } finally {
          setBusy(false)
        }
      }

      const record = review?.review
      return h(
        'section',
        { className: 'dlk-panel' },
        h(
          'div',
          { className: 'dlk-section-head' },
          h('span', { className: 'dlk-section-title' }, '审查（review 任务卡）'),
          review ? h('span', { className: 'dlk-badge' }, '第 ' + (record?.round ?? 0) + ' 轮') : null,
          h('span', { className: 'dlk-spacer' }),
          canStart
            ? h('button', { className: 'dlk-btn dlk-btn-sm dlk-btn-primary', disabled: busy, onClick: start },
              busy ? '启动中…' : record?.round ? '重新发起审查' : '发起审查')
            : null,
          allDone
            ? h('button', { className: 'dlk-btn dlk-btn-sm', onClick: () => setShowDialog(true) }, '提交审查结论')
            : null,
        ),
        h(
          'div',
          { className: 'dlk-review' },
          h('div', { className: 'dlk-meta' },
            h('span', null, review ? '状态 ' + (review.status === 'running' ? '审查中' : review.status === 'done' ? '已完成' : '待触发') : '未创建'),
            review?.sessionId ? h('span', { className: 'dlk-code' }, review.sessionId) : null,
            record?.at ? h('span', null, fmtTime(record.at)) : null,
          ),
          !allDone
            ? h('div', { className: 'dlk-banner' }, normal.length === 0
              ? '需求完成后先拆任务卡；全部任务卡完成后，这张 review 卡才会触发。'
              : '全部任务卡完成后，这张 review 卡才会触发审查。')
            : null,
          review?.sessionError ? h('div', { className: 'dlk-error-text' }, '审查会话：' + review.sessionError) : null,
          record?.verdict
            ? h('div', { className: 'dlk-meta' },
              h('span', null, '最近结论：'),
              h('span', { className: 'dlk-badge' }, VERDICT_LABEL[record.verdict] || record.verdict),
              h('span', null, '（第 ' + record.round + ' 轮）'),
            )
            : null,
          record?.summary ? h('div', { className: 'dlk-req-desc' }, record.summary) : null,
          Array.isArray(record?.findings) && record.findings.length > 0
            ? h('ul', { className: 'dlk-findings' }, record.findings.map((item, index) => h('li', { key: index }, item)))
            : null,
        ),
        showDialog ? h(ReviewDialog, {
          requirement, refresh,
          onClose: () => setShowDialog(false),
          onError: failure => { if (failure.status !== 409) onError(failure) },
        }) : null,
      )
    }

    function SplitTasksDialog({ requirement, drafts, usedIds, preselectId, projects, onClose, refresh, onError, onToast }) {
      const available = drafts.filter(draft => !usedIds.has(draft.id))
      const projectName = id => (projects ?? []).find(project => project.id === id)?.title || id
      const initial = preselectId ? available.filter(draft => draft.id === preselectId) : available
      const [selected, setSelected] = useState(() => initial.map(draft => draft.id))
      const [expanded, setExpanded] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')

      const toggle = id => {
        setSelected(current => (
          current.includes(id) ? current.filter(item => item !== id) : [...current, id]
        ))
      }

      const submit = async () => {
        if (selected.length === 0) {
          setError('至少选择一张草稿')
          return
        }
        setBusy(true)
        setError('')
        try {
          await post('/requirements/' + encodeURIComponent(requirement.id) + '/split', { draftIds: selected })
          await refresh()
          onClose()
          if (typeof onToast === 'function') onToast('已拆成 ' + selected.length + ' 张任务卡', 'ok')
        } catch (failure) {
          setError(failure.message)
          if (typeof onError === 'function') onError(failure)
        } finally {
          setBusy(false)
        }
      }

      return h(
        ModalShell,
        { title: '拆任务卡', onClose },
        h(
          'div',
          { className: 'dlk-form' },
          h('div', { className: 'dlk-sub' }, '勾选要拆成任务卡的草稿；需求未完成会自动标记完成。'),
          h(
            'div',
            { className: 'dlk-split-list' },
            available.length === 0
              ? h('div', { className: 'dlk-empty' }, '没有可拆的草稿')
              : available.map(draft => h(
                'div',
                { key: draft.id, className: 'dlk-split-item' + (selected.includes(draft.id) ? ' is-selected' : '') },
                h(
                  'div',
                  { className: 'dlk-split-row' },
                  h('input', {
                    type: 'checkbox', checked: selected.includes(draft.id),
                    onChange: () => toggle(draft.id),
                  }),
                  h('span', { className: 'dlk-split-title', onClick: () => toggle(draft.id) }, draft.title),
                  h('span', { className: 'dlk-sub' }, projectName(draft.projectId || requirement.projectId)),
                  h('button', {
                    type: 'button', className: 'dlk-btn dlk-btn-sm',
                    onClick: event => { event.stopPropagation(); setExpanded(expanded === draft.id ? '' : draft.id) },
                  }, expanded === draft.id ? '收起' : '查看'),
                ),
                expanded === draft.id
                  ? h('pre', { className: 'dlk-doc' }, String(draft.document || draft.description || '（无内容）').slice(0, 1200))
                  : null,
              )),
          ),
          error ? h('div', { className: 'dlk-error-text' }, error) : null,
          h(
            'div',
            { className: 'dlk-actions' },
            h('button', {
              type: 'button', className: 'dlk-btn dlk-btn-sm',
              onClick: () => setSelected(selected.length === available.length ? [] : available.map(draft => draft.id)),
            }, selected.length === available.length ? '清空选择' : '全选'),
            h('span', { className: 'dlk-spacer' }),
            h('button', { type: 'button', className: 'dlk-btn', onClick: onClose }, '取消'),
            h('button', {
              type: 'button', className: 'dlk-btn dlk-btn-primary',
              disabled: busy || selected.length === 0,
              onClick: submit,
            }, busy ? '拆卡中…' : '拆所选（' + selected.length + '）'),
          ),
        ),
      )
    }

    function DraftItem({ draft, used, projectName, onSplit }) {
      return h(
        'div',
        { className: 'dlk-draft' },
        h(
          'div',
          { className: 'dlk-draft-head' },
          h('span', { className: 'dlk-draft-title' }, draft.title),
          projectName ? h('span', { className: 'dlk-sub' }, projectName) : null,
          used
            ? h('span', { className: 'dlk-draft-used' }, '已拆')
            : h('button', {
              type: 'button', className: 'dlk-btn dlk-btn-sm',
              title: '选择这张草稿拆成任务卡',
              onClick: () => onSplit(draft.id),
            }, '拆卡…'),
        ),
        draft.document
          ? h('pre', { className: 'dlk-doc' }, String(draft.document))
          : null,
      )
    }

    function TaskCard({ task, dependencies, projectName, onOpen, onDragStart, onDragEnd }) {
      const urgency = URGENCY[task.urgency] || URGENCY.normal
      const [expanded, setExpanded] = useState(false)
      const blocked = task.status === 'pending' && (dependencies ?? []).some(item => item.status !== 'done')
      return h(
        'article',
        {
          className: 'dlk-task-card' + (expanded ? ' is-expanded' : ''),
          draggable: true,
          onDragStart,
          onDragEnd,
          onClick: () => setExpanded(value => !value),
          title: '点击展开/收起；待执行可拖到执行中，执行中可拖到完成',
        },
        h(
          'div',
          { className: 'dlk-task-line' },
          h('span', { className: 'dlk-task-title' }, task.title),
          blocked ? h('span', { className: 'dlk-task-lock', title: '前置任务未完成' }, '🔒') : null,
        ),
        h(
          'div',
          { className: 'dlk-task-foot' },
          h('span', { className: 'dlk-urgency', style: { color: urgency.color } },
            h('span', { className: 'dlk-urgency-dot', style: { background: urgency.color } }),
            urgency.label,
          ),
          task.sessionId ? h('span', { title: '会话 ' + task.sessionId }, '会话 ' + task.sessionId.slice(0, 6)) : null,
          projectName ? h('span', { title: '执行项目 ' + projectName }, projectName) : null,
          task.permission ? h('span', { title: '会话权限 ' + permissionLabel(task.permission) }, permissionLabel(task.permission)) : null,
          (dependencies ?? []).length > 0 ? h('span', { title: '前置任务 ' + (dependencies ?? []).length }, '依赖 ' + (dependencies ?? []).length) : null,
          task.needsAttention ? h('span', { className: 'dlk-attn', title: task.needsAttention.reason }, '需确认') : null,
          task.sessionError ? h('span', { style: { color: '#dc2626' } }, '会话异常') : null,
        ),
        expanded
          ? h(
            'div',
            { className: 'dlk-task-detail' },
            task.description ? h('div', { className: 'dlk-task-desc' }, task.description) : null,
            task.document ? h('div', { className: 'dlk-task-doc' }, '任务文档 ' + String(task.document).length + ' 字') : null,
            (dependencies ?? []).length > 0
              ? h('div', { className: 'dlk-task-deps' }, '前置：' + dependencies.map(item => (item.status === 'done' ? '✓ ' : '○ ') + item.title).join('、'))
              : null,
            h('button', {
              type: 'button', className: 'dlk-btn dlk-btn-sm',
              onClick: event => { event.stopPropagation(); onOpen(task.id) },
            }, '打开详情'),
          )
          : null,
      )
    }

    function Board() {
      const { state, error, live, refresh } = useSnapshot()
      const [selectedId, setSelectedId] = useState(null)
      const [showCreate, setShowCreate] = useState(false)
      const [showEdit, setShowEdit] = useState(false)
      const [showTaskCreate, setShowTaskCreate] = useState(false)
      const [showSplit, setShowSplit] = useState(false)
      const [splitPreselect, setSplitPreselect] = useState('')
      const [draftsOpen, setDraftsOpen] = useState(false)
      const [taskDraftId, setTaskDraftId] = useState('')
      const [openTaskId, setOpenTaskId] = useState(null)
      const [dragOver, setDragOver] = useState('')
      const [toast, setToast] = useState(null)
      const [busyAction, setBusyAction] = useState('')
      const [models, setModels] = useState([{ key: '', label: '跟随默认模型', provider: '', model: '', reasoningEffort: '' }])
      const [search, setSearch] = useState('')

      const loadModels = useCallback(async () => {
        try {
          const catalog = await get('/models')
          const options = modelOptionsFromCatalog(catalog)
          if (options.length > 1) setModels(options)
        } catch {
          // 模型目录取不到时只保留“跟随默认”；用户可点「刷新模型」重试
        }
      }, [])

      useEffect(() => {
        loadModels()
      }, [loadModels])

      const showToast = useCallback((message, kind = 'error') => {
        setToast({ message, kind, at: Date.now() })
      }, [])

      useEffect(() => {
        if (toast === null) return
        const timer = setTimeout(() => setToast(null), 4200)
        return () => clearTimeout(timer)
      }, [toast])

      const requirements = (state?.requirements ?? []).filter(item => {
        const keyword = search.trim().toLowerCase()
        if (keyword === '') return true
        return [item.title, item.description, item.document]
          .some(text => String(text ?? '').toLowerCase().includes(keyword))
      })
      const tasks = state?.tasks ?? []
      const projects = state?.projects ?? []

      const groups = useMemo(() => {
        const byProject = new Map()
        for (const item of requirements) {
          const key = item.projectId || ''
          if (!byProject.has(key)) byProject.set(key, [])
          byProject.get(key).push(item)
        }
        const result = []
        for (const project of projects) {
          const items = byProject.get(project.id)
          if (items !== undefined && items.length > 0) {
            result.push({ id: project.id, title: project.title || project.id, items })
            byProject.delete(project.id)
          }
        }
        for (const [key, items] of byProject) {
          if (items.length > 0) result.push({ id: key, title: projectTitle(projects, key), items })
        }
        for (const group of result) {
          group.items.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
        }
        return result.sort((a, b) => a.title.localeCompare(b.title, 'zh-Hans-CN'))
      }, [requirements, projects])

      const visibleIds = useMemo(() => new Set(groups.flatMap(group => group.items.map(item => item.id))), [groups])

      useEffect(() => {
        if (state === null) return
        if (selectedId !== null && visibleIds.has(selectedId)) return
        const first = groups[0]?.items[0]
        setSelectedId(first === undefined ? null : first.id)
      }, [state, groups, visibleIds, selectedId])

      useEffect(() => {
        setDraftsOpen(false)
      }, [selectedId])

      const selected = selectedId === null ? null : requirements.find(item => item.id === selectedId) || null
      const selectedTasks = selected === null ? [] : tasks.filter(task => task.requirementId === selected.id)
      const normalTasks = selectedTasks.filter(task => task.kind === 'normal')
      const reviewTask = selectedTasks.find(task => task.kind === 'review') || null
      const openTask = openTaskId === null ? null : tasks.find(task => task.id === openTaskId) || null
      const selectedModelLabel = selected === null ? ''
        : selected.model === null || selected.model === undefined
          ? '跟随默认模型'
          : models.find(item => item.provider === selected.model.provider && item.model === selected.model.model)?.label
            || (selected.model.provider + ' / ' + selected.model.model)
      const selectedTaskModelLabel = selected === null ? ''
        : selected.taskModel ? modelLabel(selected.taskModel, models) : '未指定（按默认继承）'
      const selectedReviewModelLabel = selected === null ? ''
        : selected.reviewModel ? modelLabel(selected.reviewModel, models) : '未指定（按默认继承）'

      const runAction = useCallback(async (name, action, successText) => {
        setBusyAction(name)
        try {
          await action()
          await refresh()
          if (successText) showToast(successText, 'ok')
        } catch (failure) {
          showToast(failure.message, 'error')
          await refresh()
        } finally {
          setBusyAction('')
        }
      }, [refresh, showToast])

      const transitionTask = (task, target) => {
        if (target === 'running' && task.status === 'pending') {
          runAction(task.id, () => post('/tasks/' + encodeURIComponent(task.id) + '/start', {}), '已开始执行')
          return
        }
        if (target === 'done' && task.status === 'running') {
          runAction(task.id, () => post('/tasks/' + encodeURIComponent(task.id) + '/complete', { ifVersion: task.version }), '已标记完成')
          return
        }
        if (target === 'pending' && task.status === 'done') {
          showToast('已完成的任务卡请打开详情用「重开」并填写原因', 'error')
          return
        }
        if (target !== task.status) showToast('只支持：待执行→执行中、执行中→完成', 'error')
      }

      if (state === null) {
        return h('div', { className: 'dlk-root' },
          h('style', null, STYLES),
          h('div', { className: 'dlk-sub' }, error ? '加载失败：' + error : '正在加载需求任务看板…'),
          error ? h('button', { className: 'dlk-btn', onClick: refresh }, '重试') : null,
        )
      }

      const activeCount = requirements.filter(item => item.phase !== 'passed').length
      const taskDoneCount = normalTasks.filter(task => task.status === 'done').length
      const attentionTasks = normalTasks.filter(task => task.needsAttention)

      return h(
        'div',
        { className: 'dlk-root' },
        h('style', null, STYLES),
        h(
          'header',
          { className: 'dlk-head' },
          h('div', { className: 'dlk-heading' },
            h('h2', { className: 'dlk-title' }, '需求任务看板 · 需求'),
            h('span', { className: 'dlk-sub' }, activeCount + ' 个进行中的需求 · ' + requirements.length + ' 个需求'),
          ),
          h('span', { className: 'dlk-spacer' }),
          h('span', { className: 'dlk-live' + (live ? ' is-on' : '') },
            h('span', { className: 'dlk-live-dot' }),
            live ? '实时同步' : '连接中…',
          ),
          h('input', {
            className: 'dlk-input dlk-search', value: search, placeholder: '搜索需求…',
            onChange: event => setSearch(event.target.value),
          }),
          h('button', { className: 'dlk-btn', onClick: loadModels, title: '重新拉取模型目录' }, '刷新模型'),
          h('button', { className: 'dlk-btn', onClick: refresh }, '刷新'),
          h('button', { className: 'dlk-btn dlk-btn-primary', onClick: () => setShowCreate(true) }, '+ 新建需求'),
        ),
        h(
          'div',
          { className: 'dlk-layout' },
          h(
            'aside',
            { className: 'dlk-req-list' },
            groups.length === 0
              ? h('div', { className: 'dlk-empty' }, '还没有需求，点右上角「新建需求」')
              : groups.map(group => h(
                'div',
                { key: group.id, className: 'dlk-req-group' },
                h('div', { className: 'dlk-req-group-head' },
                  h('span', { className: 'dlk-req-group-title', title: group.title }, group.title),
                  h('span', { className: 'dlk-req-group-count' }, String(group.items.length)),
                ),
                group.items.map(item => {
                  const listTasks = tasks.filter(task => task.requirementId === item.id && task.kind === 'normal')
                  const done = listTasks.filter(task => task.status === 'done').length
                  return h(
                    'button',
                    {
                      key: item.id,
                      type: 'button',
                      className: 'dlk-req-item' + (selectedId === item.id ? ' is-active' : ''),
                      onClick: () => setSelectedId(item.id),
                    },
                    h('div', { className: 'dlk-req-item-title' }, item.title),
                    h('div', { className: 'dlk-req-item-meta' },
                      h(PhaseBadge, { phase: item.phase }),
                      item.status === 'running' ? h('span', { className: 'dlk-req-live' }, item.sessionActive ? '会话在线' : '会话已结束') : null,
                    ),
                    h('div', { className: 'dlk-req-item-meta' },
                      h('span', null, '任务 ' + done + '/' + listTasks.length),
                      h('span', null, fmtTime(item.updatedAt)),
                    ),
                  )
                }),
              )),
          ),
          h(
            'section',
            { className: 'dlk-detail' },
            selected === null
              ? h('div', { className: 'dlk-panel dlk-empty' }, '选择左侧需求，或新建一个需求。')
              : [
                h(
                  'div',
                  { key: 'head', className: 'dlk-panel' },
                  h(
                    'div',
                    { className: 'dlk-req-head' },
                    h('h3', { className: 'dlk-req-title' }, selected.title),
                    h(PhaseBadge, { phase: selected.phase }),
                    h('span', { className: 'dlk-spacer' }),
                    selected.status === 'done'
                      ? null
                      : h('button', {
                        className: 'dlk-btn dlk-btn-sm dlk-btn-primary',
                        disabled: busyAction === 'complete-req',
                        title: '确认需求已完成；之后才能拆任务卡',
                        onClick: () => runAction('complete-req', () => post('/requirements/' + encodeURIComponent(selected.id) + '/complete', { ifVersion: selected.version }), '需求已完成，可以拆任务卡'),
                      }, '标记需求完成'),
                    selected.status !== 'running'
                      ? h('button', {
                        className: 'dlk-btn dlk-btn-sm',
                        disabled: busyAction === 'start-req' || (selected.status === 'done' && normalTasks.length > 0),
                        title: selected.status === 'done' && normalTasks.length > 0 ? '已有任务卡，不能重新执行需求' : '重新唤起需求会话',
                        onClick: () => runAction('start-req', () => post('/requirements/' + encodeURIComponent(selected.id) + '/start', {}), '需求会话已启动'),
                      }, selected.status === 'done' ? '重新执行需求' : '启动需求会话')
                      : null,
                    h('button', { className: 'dlk-btn dlk-btn-sm', onClick: () => setShowEdit(true) }, '编辑'),
                    h('button', {
                      className: 'dlk-btn dlk-btn-sm dlk-btn-danger',
                      disabled: busyAction === 'delete-req',
                      title: normalTasks.length > 0 ? '连同任务卡一起删除' : '删除需求',
                      onClick: () => {
                        const message = normalTasks.length > 0
                          ? '需求「' + selected.title + '」下有 ' + normalTasks.length + ' 张任务卡，删除会连同任务卡一起删除。确认？'
                          : '删除需求「' + selected.title + '」？'
                        if (!window.confirm(message)) return
                        runAction('delete-req', () => post('/requirements/' + encodeURIComponent(selected.id) + '/delete', {
                          ifVersion: selected.version,
                          withTasks: normalTasks.length > 0,
                        }), '需求已删除')
                      },
                    }, '删除'),
                  ),
                  h('div', { className: 'dlk-meta' },
                    h('span', null, '项目：' + projectTitle(projects, selected.projectId)),
                    h('span', null, '拆分粒度：' + (GRANULARITY_OPTIONS.find(item => item.value === selected.granularity)?.label || '按项目/端')),
                    h('span', { title: '该需求下新建任务卡的默认会话权限' },
                      '任务权限：' + permissionLabel(selected.permission || DEFAULT_TASK_PERMISSION)),
                    h('span', null, '模型：' + selectedModelLabel),
                    h('span', { title: '该需求下任务卡未单独指定模型时使用；留空按默认继承' },
                      '任务卡模型：' + selectedTaskModelLabel),
                    h('span', { title: '自动生成的 review 卡使用；留空按默认继承' },
                      'review 卡模型：' + selectedReviewModelLabel),
                    h('span', null, selected.autoStart ? '拆卡后自动开始' : '手动开始任务'),
                    h('span', null, selected.scheduleAt && selected.scheduleAt > 0
                      ? '定时：' + fmtTime(selected.scheduleAt) + (selected.scheduleFiredAt ? '（已触发）' : '（待触发）')
                      : '未设定时'),
                    selected.scheduleAt && selected.scheduleAt > 0 && !selected.scheduleFiredAt
                      ? h('button', {
                        className: 'dlk-btn dlk-btn-sm',
                        disabled: busyAction === 'clear-schedule',
                        title: '取消尚未触发的定时',
                        onClick: () => runAction('clear-schedule',
                          () => post('/requirements/' + encodeURIComponent(selected.id) + '/update', { ifVersion: selected.version, scheduleAt: '' }),
                          '已取消定时'),
                      }, '取消定时')
                      : null,
                    selected.branch ? h('span', null, '分支：' + selected.branch) : null,
                    h('span', null, '版本 v' + selected.version),
                    h('span', null, '创建 ' + fmtTime(selected.createdAt)),
                    selected.sessionId
                      ? h('span', { title: '需求会话 id' },
                        '需求会话：',
                        h('code', { className: 'dlk-code' }, selected.sessionId),
                        selected.sessionActive ? '（会话在线）' : '（会话已结束）',
                        ' ',
                        h('button', {
                          className: 'dlk-btn dlk-btn-sm',
                          onClick: () => jumpToSession(selected.sessionId),
                        }, '打开会话'))
                      : h('span', null, '需求会话：未创建'),
                  ),
                  selected.sessionError
                    ? h('div', { className: 'dlk-error-text', style: { marginTop: 8 } }, '需求会话错误：' + selected.sessionError)
                    : null,
                  selected.scheduleError
                    ? h('div', { className: 'dlk-error-text', style: { marginTop: 8 } }, '定时触发失败（已尝试 ' + (selected.scheduleAttempts || 0) + ' 次）：' + selected.scheduleError)
                    : null,
                  attentionTasks.length > 0
                    ? h('div', { className: 'dlk-banner dlk-banner-warn', style: { marginTop: 8 } },
                      attentionTasks.length + ' 张任务卡需确认：' + attentionTasks.map(task => task.title).join('、')
                      + '。会话已结束但任务未完成（或结束异常）；打开任务卡确认后，可点「重新开始执行」重跑或手动标记完成。')
                    : null,
                  selected.description
                    ? h('div', { className: 'dlk-req-desc', style: { marginTop: 8 } }, selected.description)
                    : null,
                  selected.status !== 'done'
                    ? h('div', { className: 'dlk-banner dlk-banner-warn', style: { marginTop: 8 } },
                      selected.sessionActive
                        ? '需求会话只读（不改代码），可多轮沟通：先讨论目标与方案，稳定后写入需求文档与拆卡草稿，再点「标记需求完成」。'
                        : '需求会话当前未运行：可点「启动需求会话」继续沟通，或直接点「标记需求完成」进入拆卡。')
                    : h('div', { className: 'dlk-banner', style: { marginTop: 8 } },
                      '任务完成后如需调整：打开需求会话提出调整，产出的调整内容会直接发送到对应任务会话。'),
                  h(
                    'div',
                    { className: 'dlk-doc-block' },
                    h(
                      'div',
                      { className: 'dlk-section-head' },
                      h('span', { className: 'dlk-section-title' }, '需求文档'),
                      h('span', { className: 'dlk-spacer' }),
                      h('button', { className: 'dlk-btn dlk-btn-sm', onClick: () => setShowEdit(true) },
                        selected.document ? '编辑文档' : '写需求文档'),
                    ),
                    selected.document
                      ? h('pre', { className: 'dlk-doc' }, selected.document)
                      : h('div', { className: 'dlk-empty' }, '还没有需求文档。需求会话讨论稳定后把最终内容写进来，拆任务卡会以它为依据。'),
                  ),
                  selected.granularity !== 'none' && Array.isArray(selected.taskDrafts) && selected.taskDrafts.length > 0
                    ? h(
                      'div',
                      { className: 'dlk-doc-block' },
                      h(
                        'div',
                        { className: 'dlk-section-head' },
                        h('span', { className: 'dlk-section-title' }, '任务拆卡草稿 ' + selected.taskDrafts.length),
                        h('span', { className: 'dlk-sub' }, draftsOpen ? '已展开' : '整体折叠，点展开查看'),
                        h('span', { className: 'dlk-spacer' }),
                        h('button', {
                          type: 'button', className: 'dlk-btn dlk-btn-sm',
                          onClick: () => setDraftsOpen(value => !value),
                        }, draftsOpen ? '收起' : '展开'),
                        h('button', {
                          type: 'button', className: 'dlk-btn dlk-btn-sm dlk-btn-primary',
                          title: '打开草稿列表，勾选要拆成任务卡的草稿',
                          onClick: () => { setSplitPreselect(''); setShowSplit(true) },
                        }, '选择拆卡…'),
                      ),
                      draftsOpen
                        ? h(
                          'div',
                          { className: 'dlk-draft-list' },
                          selected.taskDrafts.map(draft => h(DraftItem, {
                            key: draft.id,
                            draft,
                            projectName: projectTitle(projects, draft.projectId || selected.projectId),
                            used: normalTasks.some(task => task.draftId === draft.id),
                            onSplit: draftId => { setSplitPreselect(draftId); setShowSplit(true) },
                          })),
                        )
                        : null,
                    )
                    : null,
                ),
                h(
                  'div',
                  { key: 'tasks', className: 'dlk-panel' },
                  h(
                    'div',
                    { className: 'dlk-section-head' },
                    h('span', { className: 'dlk-section-title' }, selected.granularity === 'none' ? '任务卡（无需拆分）' : '任务卡 ' + taskDoneCount + '/' + normalTasks.length),
                    h('span', { className: 'dlk-spacer' }),
                    selected.granularity === 'none'
                      ? null
                      : h('button', {
                        className: 'dlk-btn dlk-btn-sm dlk-btn-primary',
                        title: '拆一张任务卡；需求未完成时会自动标记完成',
                        onClick: () => { setTaskDraftId(''); setShowTaskCreate(true) },
                      }, '+ 拆任务卡'),
                  ),
                  selected.granularity === 'none'
                    ? h('div', { className: 'dlk-banner' }, '该需求设置为「不拆任务」：需求完成即通过，不会创建任务卡与 review。需要拆卡时，点「编辑」把拆分粒度改为按项目/模块/功能点。')
                    : selected.status !== 'done'
                    ? h('div', { className: 'dlk-banner' }, '可以直接拆任务卡（需求会自动标记完成）；每张任务卡对应一个独立会话。')
                    : h(
                      'div',
                      { className: 'dlk-columns' },
                      COLUMNS.map(column => {
                        const columnTasks = normalTasks.filter(task => task.status === column.id)
                        return h(
                          'section',
                          {
                            key: column.id,
                            className: 'dlk-col' + (dragOver === column.id ? ' is-over' : ''),
                            onDragOver: event => {
                              event.preventDefault()
                              if (dragOver !== column.id) setDragOver(column.id)
                            },
                            onDragLeave: event => {
                              if (!event.currentTarget.contains(event.relatedTarget)) setDragOver('')
                            },
                            onDrop: event => {
                              event.preventDefault()
                              setDragOver('')
                              const id = event.dataTransfer.getData('text/plain')
                              const task = normalTasks.find(item => item.id === id)
                              if (task !== undefined) transitionTask(task, column.id)
                            },
                          },
                          h(
                            'header',
                            { className: 'dlk-col-head' },
                            h('span', { className: 'dlk-col-dot', style: { background: column.color } }),
                            h('span', { className: 'dlk-col-title' }, column.title),
                            h('span', { className: 'dlk-col-count' }, columnTasks.length),
                          ),
                          h(
                            'div',
                            { className: 'dlk-col-body' },
                            columnTasks.map(task => h(TaskCard, {
                              key: task.id,
                              task,
                              dependencies: (task.blockedBy ?? []).map(dependencyId => normalTasks.find(item => item.id === dependencyId)).filter(Boolean),
                              projectName: projectTitle(projects, task.projectId || selected.projectId),
                              onOpen: setOpenTaskId,
                              onDragStart: event => {
                                event.dataTransfer.setData('text/plain', task.id)
                                event.dataTransfer.effectAllowed = 'move'
                              },
                              onDragEnd: () => setDragOver(''),
                            })),
                            columnTasks.length === 0 ? h('div', { className: 'dlk-empty' }, '拖到这里') : null,
                          ),
                        )
                      }),
                    ),
                ),
                selected.granularity === 'none' ? null : h(ReviewSection, {
                  key: 'review',
                  requirement: selected,
                  review: reviewTask,
                  normal: normalTasks,
                  refresh,
                  onError: failure => showToast(failure.message, 'error'),
                }),
              ],
          ),
        ),
        toast !== null ? h('div', { className: 'dlk-toast ' + (toast.kind === 'ok' ? 'is-ok' : 'is-error') }, toast.message) : null,
        showCreate ? h(RequirementForm, {
          mode: 'create',
          projects,
          models,
          defaultProjectId: selected?.projectId || (projects[0]?.id ?? ''),
          onClose: () => setShowCreate(false),
          onSaved: async () => { setShowCreate(false); await refresh(); showToast('需求已创建，需求会话已唤起', 'ok') },
          onError: failure => showToast(failure.message, 'error'),
        }) : null,
        showEdit && selected !== null ? h(RequirementForm, {
          mode: 'edit',
          requirement: selected,
          projects,
          models,
          onClose: () => setShowEdit(false),
          onSaved: async () => { setShowEdit(false); await refresh(); showToast('需求已保存', 'ok') },
          onError: failure => showToast(failure.message, 'error'),
        }) : null,
        showTaskCreate && selected !== null ? h(TaskCreateForm, {
          requirement: selected,
          projects,
          models,
          initialDraft: selected.taskDrafts?.find(draft => draft.id === taskDraftId),
          onClose: () => { setShowTaskCreate(false); setTaskDraftId('') },
          onSaved: async () => { setShowTaskCreate(false); setTaskDraftId(''); await refresh(); showToast('任务卡已创建', 'ok') },
          onError: failure => showToast(failure.message, 'error'),
        }) : null,
        openTask !== null ? h(TaskDetail, {
          task: openTask,
          requirement: selected,
          projects,
          models,
          siblings: normalTasks,
          refresh,
          onClose: () => setOpenTaskId(null),
          onError: failure => showToast(failure.message, 'error'),
          onToast: showToast,
        }) : null,
        showSplit && selected !== null && selected.granularity !== 'none' ? h(SplitTasksDialog, {
          requirement: selected,
          drafts: Array.isArray(selected.taskDrafts) ? selected.taskDrafts : [],
          usedIds: new Set(normalTasks.map(task => task.draftId).filter(Boolean)),
          preselectId: splitPreselect,
          projects,
          onClose: () => { setShowSplit(false); setSplitPreselect('') },
          refresh,
          onError: failure => showToast(failure.message, 'error'),
          onToast: showToast,
        }) : null,
        error ? h('div', { className: 'dlk-toast is-error' }, error) : null,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const slots = ctx.slots ?? ctx.get?.('slots')
        if (slots === undefined) throw new Error('需求任务看板需要 DSH 面板槽位服务（slots）')
        hostCtx = ctx
        const disposers = []
        try {
          disposers.push(slots.inject('main', () => slots.register({ name: 'main', key: PANEL_ID }, Board)))
          disposers.push(slots.inject('sidebar.panellist', () => slots.register({
            name: 'sidebar.panellist', id: PANEL_ID, order: 20, label: () => '需求任务看板',
          }, SidebarIcon)))
        } catch (error) {
          for (const dispose of disposers.splice(0).reverse()) {
            try { dispose() } catch { /* 忽略 */ }
          }
          throw error
        }
        return () => {
          for (const dispose of disposers.splice(0).reverse()) {
            try { dispose() } catch { /* 忽略 */ }
          }
        }
      },
    }
  },
})
