/**
 * Gitea connector — browser half.
 *
 * Loaded by the Harness shell as a CJS factory whose id equals the package
 * name. Registers one `settings.section` page: the guided setup for a private
 * Gitea. All privileged work (Gitea API calls, token and webhook secret) stays
 * in the Host half behind `/gitea-connector/api/**`; this file only renders
 * forms and calls that same-origin API.
 */

window.__ModuleLoader__.load({
  id: 'dsh-gitea-connector',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    var React = require('react')
    var h = React.createElement

    var API = '/gitea-connector/api'
    var uiWorkspace = null
    var PLUGIN_ID = 'gitea-connector'
    var DISPLAY_NAME = 'Gitea'

    var EVENT_CHOICES = [
      ['pull_request', '拉取请求'],
      ['push', '推送'],
      ['issues', '工单'],
      ['issue_comment', '工单评论'],
      ['release', '发布'],
      ['repository', '仓库'],
    ]

    var EVENT_LABEL = {}
    EVENT_CHOICES.forEach(function (entry) { EVENT_LABEL[entry[0]] = entry[1] })

    var PRESET_CHOICES = ['read-only', 'workspace-write', 'danger-full-access']
    var AGENT_PRESETS = ['standard', 'minimal', 'ptc', 'cordis']

    var C = {
      base: 'var(--dsw-alias-bg-base)',
      layer1: 'var(--dsw-alias-bg-layer-1)',
      layer2: 'var(--dsw-alias-bg-layer-2)',
      border: 'var(--dsw-alias-border-l1)',
      border2: 'var(--dsw-alias-border-l2)',
      text: 'var(--dsw-alias-label-primary)',
      dim: 'var(--dsw-alias-label-secondary)',
      brand: 'var(--dsw-alias-brand-primary)',
      error: 'var(--dsw-alias-state-error-primary)',
      success: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
    }

    var S = {
      page: { padding: '24px 32px', maxWidth: '880px', color: C.text, fontSize: '13px', lineHeight: 1.55 },
      h1: { fontSize: '18px', fontWeight: 600, margin: '0 0 4px' },
      sub: { color: C.dim, margin: '0 0 24px' },
      card: { background: C.layer1, border: '1px solid ' + C.border, borderRadius: '10px', padding: '16px 18px', marginBottom: '14px' },
      cardTitle: { fontSize: '14px', fontWeight: 600, margin: '0 0 2px' },
      cardHint: { color: C.dim, fontSize: '12px', margin: '0 0 14px' },
      row: { display: 'flex', gap: '10px', alignItems: 'flex-end', flexWrap: 'wrap' },
      field: { display: 'flex', flexDirection: 'column', gap: '4px', flex: '1 1 220px', minWidth: '160px' },
      label: { fontSize: '12px', color: C.dim },
      input: {
        background: C.base, color: C.text, border: '1px solid ' + C.border2, borderRadius: '6px',
        padding: '6px 8px', fontSize: '13px', fontFamily: 'inherit', width: '100%', boxSizing: 'border-box',
      },
      select: {
        background: C.base, color: C.text, border: '1px solid ' + C.border2, borderRadius: '6px',
        padding: '6px 8px', fontSize: '13px', fontFamily: 'inherit', width: '100%', boxSizing: 'border-box',
      },
      button: {
        background: C.layer2, color: C.text, border: '1px solid ' + C.border2, borderRadius: '6px',
        padding: '6px 12px', fontSize: '13px', fontFamily: 'inherit', cursor: 'pointer',
      },
      primary: {
        background: C.brand, color: C.base, border: '1px solid ' + C.brand, borderRadius: '6px',
        padding: '6px 12px', fontSize: '13px', fontFamily: 'inherit', cursor: 'pointer', fontWeight: 600,
      },
      danger: {
        background: 'transparent', color: C.error, border: '1px solid ' + C.border2, borderRadius: '6px',
        padding: '6px 12px', fontSize: '13px', fontFamily: 'inherit', cursor: 'pointer',
      },
      note: { fontSize: '12px', marginTop: '10px' },
      mapping: { background: C.layer2, border: '1px solid ' + C.border, borderRadius: '8px', padding: '12px', marginBottom: '10px' },
      chips: { display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '6px' },
      chip: {
        border: '1px solid ' + C.border2, borderRadius: '999px', padding: '3px 10px', fontSize: '12px',
        cursor: 'pointer', userSelect: 'none', color: C.dim, background: 'transparent', fontFamily: 'inherit',
      },
      chipOn: { borderColor: C.brand, color: C.brand },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '12px' },
    }

    /**
     * Turn a bare transport failure into something actionable. The Host half
     * answers an unknown endpoint with "no route for …", which really means the
     * page is newer than the running process.
     */
    function explainError(error) {
      var message = (error && error.message) ? error.message : String(error)
      if (/no route for/i.test(message)) {
        return message + '　——　Host 端没有这个接口：插件文件已更新，但 DSH 尚未重启。请重启 DSH 后再试。'
      }
      return message
    }

    /** Merge two style objects. React rejects a `style` string, so never concatenate. */
    function merge(base, extra) { return Object.assign({}, base, extra) }

    /** One same-origin call against the Host half. */
    function api(path, init) {
      var options = init || {}
      return fetch(API + path, {
        method: options.method || 'GET',
        headers: Object.assign({ 'content-type': 'application/json' }, options.headers || {}),
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      }).then(function (response) {
        return response.json().catch(function () { return { ok: false, error: { message: 'invalid response' } } })
          .then(function (payload) {
            if (response.ok && payload && payload.ok) return payload
            var message = payload && payload.error ? payload.error.message : 'request failed (' + response.status + ')'
            var error = new Error(message)
            error.status = response.status
            throw error
          })
      })
    }

    function Field(props) {
      return h('label', { style: S.field },
        h('span', { style: S.label }, props.label),
        props.children)
    }

    function TextInput(props) {
      return h('input', {
        style: S.input,
        type: props.type || 'text',
        value: props.value,
        placeholder: props.placeholder,
        spellCheck: false,
        onChange: function (event) { props.onChange(event.target.value) },
      })
    }

    function Select(props) {
      return h('select', {
        style: S.select,
        value: props.value,
        onChange: function (event) { props.onChange(event.target.value) },
      }, props.options.map(function (option) {
        return h('option', { key: option[0], value: option[0] }, option[1])
      }))
    }

    function Chips(props) {
      return h('div', { style: S.chips }, props.options.map(function (option) {
        var on = props.value.indexOf(option[0]) !== -1
        return h('button', {
          key: option[0],
          type: 'button',
          style: on ? Object.assign({}, S.chip, S.chipOn) : S.chip,
          onClick: function () {
            var next = on
              ? props.value.filter(function (value) { return value !== option[0] })
              : props.value.concat([option[0]])
            props.onChange(next)
          },
        }, option[1])
      }))
    }

    function emptyMapping() {
      return {
        id: 'mapping-' + Math.random().toString(36).slice(2, 8),
        enabled: true,
        match: { kind: 'org', value: '' },
        workspaceTemplate: '',
        agentPreset: 'standard',
        permissionPreset: 'read-only',
        events: ['pull_request'],
        actions: ['opened', 'synchronized'],
        onlyNonDraft: true,
        promptTemplate: '',
      }
    }

    function GiteaSection() {
      var configState = React.useState(null)
      var config = configState[0]
      var setConfig = configState[1]

      var baseUrlState = React.useState('')
      var baseUrl = baseUrlState[0]
      var setBaseUrl = baseUrlState[1]

      var publicBaseUrlState = React.useState('')
      var publicBaseUrl = publicBaseUrlState[0]
      var setPublicBaseUrl = publicBaseUrlState[1]

      var tokenState = React.useState('')
      var token = tokenState[0]
      var setToken = tokenState[1]

      var botTokenState = React.useState('')
      var botToken = botTokenState[0]
      var setBotToken = botTokenState[1]

      var mappingsState = React.useState([])
      var mappings = mappingsState[0]
      var setMappings = mappingsState[1]

      var busyState = React.useState('')
      var busy = busyState[0]
      var setBusy = busyState[1]

      var messageState = React.useState(null)
      var message = messageState[0]
      var setMessage = messageState[1]

      var probeState = React.useState(null)
      var probe = probeState[0]
      var setProbe = probeState[1]

      var expandedState = React.useState({})
      var expanded = expandedState[0]
      var setExpanded = expandedState[1]

      var readinessState = React.useState({})
      var readiness = readinessState[0]
      var setReadiness = readinessState[1]

      var checkTimer = React.useRef(null)

      var pickerState = React.useState(null)
      var picker = pickerState[0]
      var setPicker = pickerState[1]

      React.useEffect(function () {
        var alive = true
        api('/config').then(function (payload) {
          if (!alive) return
          setConfig(payload)
          setBaseUrl(payload.config.baseUrl)
          setPublicBaseUrl(payload.config.publicBaseUrl)
          setMappings(payload.config.mappings)
          checkWorkspaces(payload.config.mappings)
        }).catch(function (error) {
          if (alive) setMessage({ kind: 'error', text: '读取配置失败：' + explainError(error) })
        })
        return function () { alive = false }
      }, [])

      function report(kind, text) { setMessage({ kind: kind, text: text }) }

      function run(label, action) {
        setBusy(label)
        setMessage(null)
        return action().then(function (result) {
          setBusy('')
          return result
        }).catch(function (error) {
          setBusy('')
          report('error', explainError(error))
          throw error
        })
      }

      function save() {
        return run('save', function () {
          return api('/config', {
            method: 'PUT',
            body: {
              baseUrl: baseUrl,
              publicBaseUrl: publicBaseUrl,
              token: token,
              botToken: botToken,
              mappings: mappings,
            },
          }).then(function (payload) {
            setConfig(payload)
            setMappings(payload.config.mappings)
            setToken('')
            setBotToken('')
            checkWorkspaces(payload.config.mappings)
            report('success', '配置已保存')
            return payload
          })
        })
      }

      function testConnection() {
        return run('test', function () {
          return api('/connection/test', { method: 'POST', body: { baseUrl: baseUrl, token: token } })
            .then(function (payload) {
              setProbe(payload)
              report('success', '连接成功：' + payload.version + ' / ' + payload.user.login)
            })
        })
      }

      function installHook(mapping) {
        return run('hook:' + mapping.id, function () {
          return save().then(function () {
            return api('/hooks/install', { method: 'POST', body: { mappingId: mapping.id } })
          }).then(function (payload) {
            setConfig(payload)
            setMappings(payload.config.mappings)
            report('success', 'webhook 已安装：' + payload.hook.config.url)
          })
        })
      }

      function testHook(mapping) {
        return run('send:' + mapping.id, function () {
          return api('/hooks/test', { method: 'POST', body: { mappingId: mapping.id } }).then(function () {
            report('success', '测试投递已发出，稍后在会话列表查看是否创建了 Session')
          })
        })
      }

      function removeHook(mapping) {
        return run('del:' + mapping.id, function () {
          return api('/hooks', { method: 'DELETE', body: { mappingId: mapping.id } }).then(function (payload) {
            setConfig(payload)
            report('success', 'webhook 已删除')
          })
        })
      }

      function updateMapping(id, patch) {
        setMappings(function (current) {
          return current.map(function (mapping) {
            return mapping.id === id ? Object.assign({}, mapping, patch) : mapping
          })
        })
      }

      function hookFor(mapping) {
        if (!config || !config.config || !config.config.hooks) return null
        return config.config.hooks.filter(function (hook) { return hook.mappingId === mapping.id })[0] || null
      }

      var tokenInfo = config && config.credentials ? config.credentials.token : null
      var secretInfo = config && config.credentials ? config.credentials.secret : null
      var botTokenInfo = config && config.credentials ? config.credentials.botToken : null

      function toggleMapping(id) {
        setExpanded(function (current) {
          var next = Object.assign({}, current)
          next[id] = current[id] !== true
          return next
        })
      }

      /** Ask the Host whether each mapping's workspace template resolves today. */
      function checkWorkspaces(list) {
        var items = (list || []).map(function (mapping) {
          return { id: mapping.id, template: mapping.workspaceTemplate }
        })
        if (items.length === 0) { setReadiness({}); return Promise.resolve() }
        return api('/workspace/check', { method: 'POST', body: { templates: items } })
          .then(function (payload) {
            var next = {}
            payload.results.forEach(function (result) { next[result.id] = result })
            setReadiness(next)
          })
          .catch(function () { /* readiness is advisory; never block editing */ })
      }

      /** Debounced recheck after an edit to the workspace template. */
      function scheduleCheck(list) {
        if (checkTimer.current) clearTimeout(checkTimer.current)
        checkTimer.current = setTimeout(function () { checkWorkspaces(list) }, 350)
      }

      /** Open the in-app directory browser for one mapping. */
      function openPicker(mapping) {
        setPicker({
          mappingId: mapping.id,
          path: '',
          parent: null,
          directories: [],
          loading: true,
          error: '',
          newName: '',
        })
        loadDirectory('')
      }

      /** List one directory level from the Host. */
      function loadDirectory(path) {
        setPicker(function (current) {
          return current === null ? null : Object.assign({}, current, { loading: true, error: '' })
        })
        return api('/workspace/list', { method: 'POST', body: { path: path } })
          .then(function (payload) {
            setPicker(function (current) {
              if (current === null) return null
              return Object.assign({}, current, {
                path: payload.path,
                parent: payload.parent,
                directories: payload.directories,
                loading: false,
                error: '',
              })
            })
          })
          .catch(function (error) {
            setPicker(function (current) {
              if (current === null) return null
              return Object.assign({}, current, { loading: false, error: explainError(error) })
            })
          })
      }

      /** Create a child folder in the directory the browser is showing. */
      function createFolderInPicker() {
        if (picker === null) return Promise.resolve()
        var name = String(picker.newName || '').trim()
        if (name === '') return Promise.resolve()
        var parent = picker.path.replace(/\/+$/, '')
        return api('/workspace/create', { method: 'POST', body: { path: parent + '/' + name } })
          .then(function (payload) {
            setPicker(function (current) {
              return current === null ? null : Object.assign({}, current, { newName: '' })
            })
            report('success', '已创建：' + payload.path)
            return loadDirectory(picker.path)
          })
          .catch(function (error) {
            setPicker(function (current) {
              return current === null ? null : Object.assign({}, current, { error: explainError(error) })
            })
          })
      }

      /** Accept the directory the browser currently shows. */
      function chooseCurrentDirectory() {
        if (picker === null || picker.path === '') return
        updateMapping(picker.mappingId, { workspaceTemplate: picker.path })
        checkWorkspaces([{ id: picker.mappingId, workspaceTemplate: picker.path }])
        setPicker(null)
      }

      function renderPicker() {
        if (picker === null) return null
        return h('div', {
          style: {
            position: 'fixed', inset: 0, zIndex: 1000,
            background: 'rgba(0,0,0,0.45)', display: 'flex',
            alignItems: 'center', justifyContent: 'center', padding: '24px',
          },
        },
          h('div', {
            style: {
              background: C.layer1, border: '1px solid ' + C.border2, borderRadius: '10px',
              width: '640px', maxWidth: '100%', maxHeight: '80vh', display: 'flex',
              flexDirection: 'column', color: C.text, fontSize: '13px',
            },
          },
            h('div', { style: { padding: '14px 16px', borderBottom: '1px solid ' + C.border } },
              h('div', { style: { fontWeight: 600, marginBottom: '6px' } }, '选择工作区目录'),
              h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
                h('button', {
                  type: 'button',
                  style: S.button,
                  disabled: picker.parent === null || picker.parent === undefined,
                  onClick: function () { loadDirectory(picker.parent) },
                }, '上一级'),
                h('span', { style: { fontFamily: 'ui-monospace, Menlo, monospace', fontSize: '12px', color: C.dim, wordBreak: 'break-all' } },
                  picker.path === '' ? '（主目录）' : picker.path))),

            h('div', { style: { overflowY: 'auto', flex: '1 1 auto', padding: '6px 8px' } },
              picker.loading ? h('div', { style: { padding: '12px', color: C.dim } }, '正在读取…') : null,
              picker.error !== '' ? h('div', { style: { padding: '12px', color: C.error } }, picker.error) : null,
              !picker.loading && picker.directories.length === 0 && picker.error === ''
                ? h('div', { style: { padding: '12px', color: C.dim } }, '没有子目录')
                : null,
              picker.directories.map(function (entry) {
                return h('button', {
                  key: entry.path,
                  type: 'button',
                  style: {
                    display: 'block', width: '100%', textAlign: 'left', background: 'transparent',
                    border: 'none', color: C.text, padding: '6px 8px', fontSize: '13px',
                    fontFamily: 'inherit', cursor: 'pointer', borderRadius: '6px',
                  },
                  onMouseEnter: function (event) { event.currentTarget.style.background = C.layer2 },
                  onMouseLeave: function (event) { event.currentTarget.style.background = 'transparent' },
                  onClick: function () { loadDirectory(entry.path) },
                }, '📁 ' + entry.name)
              })),

            h('div', { style: { padding: '10px 16px', borderTop: '1px solid ' + C.border, display: 'flex', gap: '8px', alignItems: 'center' } },
              h(TextInput, {
                value: picker.newName,
                placeholder: '新建文件夹名称',
                onChange: function (value) {
                  setPicker(function (current) {
                    return current === null ? null : Object.assign({}, current, { newName: value })
                  })
                },
              }),
              h('button', { type: 'button', style: S.button, onClick: function () { createFolderInPicker() } }, '新建文件夹')),

            h('div', { style: { padding: '12px 16px', borderTop: '1px solid ' + C.border, display: 'flex', justifyContent: 'flex-end', gap: '8px' } },
              h('button', { type: 'button', style: S.button, onClick: function () { setPicker(null) } }, '取消'),
              h('button', {
                type: 'button',
                style: S.primary,
                disabled: picker.path === '',
                onClick: chooseCurrentDirectory,
              }, '选择此目录'))))
      }

      function renderMapping(mapping) {
        var hook = hookFor(mapping)
        var open = expanded[mapping.id] === true
        var ready = readiness[mapping.id]
        var kindLabel = mapping.match.kind === 'org' ? '组织' : (mapping.match.kind === 'user' ? '用户' : '仓库')
        var status = [
          mapping.events.map(function (id) { return EVENT_LABEL[id] || id }).join(' / '),
          hook ? 'hook #' + hook.hookId : '未安装 webhook',
        ].join(' · ')

        var wsColor = ready === undefined ? C.dim : (ready.ready ? C.success : C.error)
        var wsText = (mapping.workspaceTemplate || '未填写工作区')
          + (ready === undefined ? '' : ' · ' + ready.reason)

        return h('div', { key: mapping.id, style: S.mapping },
          h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: '12px', justifyContent: 'space-between' } },
            h('div', { style: { minWidth: 0, flex: '1 1 auto' } },
              h('div', { style: { fontWeight: 600 } }, kindLabel + '：' + (mapping.match.value || '（未填写）')),
              h('div', { style: { color: C.dim, fontSize: '12px', marginTop: '2px' } }, status),
              h('div', { style: { fontSize: '12px', marginTop: '2px', color: wsColor, wordBreak: 'break-all' } }, wsText)),
            h('button', {
              type: 'button',
              style: S.button,
              onClick: function () { toggleMapping(mapping.id) },
            }, open ? '收起' : '展开')),

          open
            ? h('div', { style: { marginTop: '14px' } },
                h('div', { style: S.row },
                  h(Field, { label: '匹配范围' },
                    h(Select, {
                      value: mapping.match.kind,
                      options: [['org', '组织'], ['user', '用户（该账号下全部仓库）'], ['repo', '单个仓库']],
                      onChange: function (value) {
                        updateMapping(mapping.id, { match: { kind: value, value: mapping.match.value } })
                      },
                    })),
                  h(Field, {
                    label: mapping.match.kind === 'repo'
                      ? 'owner/repo'
                      : (mapping.match.kind === 'org' ? '组织名' : '用户名'),
                  },
                    h(TextInput, {
                      value: mapping.match.value,
                      placeholder: mapping.match.kind === 'repo'
                        ? 'platform/api'
                        : (mapping.match.kind === 'org' ? 'platform' : 'giteaadmin'),
                      onChange: function (value) {
                        updateMapping(mapping.id, { match: { kind: mapping.match.kind, value: value } })
                      },
                    }))),

                h('div', { style: merge(S.row, { marginTop: '10px', alignItems: 'flex-end' }) },
                  h(Field, { label: '本地工作区（绝对路径，可用 {owner} {repo} {full_name}）' },
                    h(TextInput, {
                      value: mapping.workspaceTemplate,
                      placeholder: '/srv/repos/{full_name}',
                      onChange: function (value) {
                        updateMapping(mapping.id, { workspaceTemplate: value })
                        scheduleCheck([{ id: mapping.id, workspaceTemplate: value }])
                      },
                    })),
                  h('button', {
                    type: 'button',
                    style: S.button,
                    onClick: function () { openPicker(mapping) },
                  }, '浏览…')),

                h('div', { style: merge(S.row, { marginTop: '10px' }) },
                  h(Field, { label: 'agent 预设' },
                    h(Select, {
                      value: mapping.agentPreset,
                      options: AGENT_PRESETS.map(function (name) { return [name, name] }),
                      onChange: function (value) { updateMapping(mapping.id, { agentPreset: value }) },
                    })),
                  h(Field, { label: '权限预设' },
                    h(Select, {
                      value: mapping.permissionPreset,
                      options: PRESET_CHOICES.map(function (name) { return [name, name] }),
                      onChange: function (value) { updateMapping(mapping.id, { permissionPreset: value }) },
                    })),
                  h(Field, { label: '写回 PR' },
                    h('label', { style: merge(S.label, { display: 'flex', alignItems: 'center', gap: '6px', paddingTop: '8px' }) },
                      h('input', {
                        type: 'checkbox',
                        checked: mapping.commentOnPr !== false,
                        onChange: function (event) { updateMapping(mapping.id, { commentOnPr: event.target.checked }) },
                      }),
                      '评审后自动评论')),
                  h(Field, { label: '仅非 draft PR' },
                    h('label', { style: merge(S.label, { display: 'flex', alignItems: 'center', gap: '6px', paddingTop: '8px' }) },
                      h('input', {
                        type: 'checkbox',
                        checked: mapping.onlyNonDraft,
                        onChange: function (event) { updateMapping(mapping.id, { onlyNonDraft: event.target.checked }) },
                      }),
                      '跳过 draft'))),

                h('div', { style: merge(S.label, { marginTop: '10px' }) }, '触发事件'),
                h(Chips, {
                  value: mapping.events,
                  options: EVENT_CHOICES,
                  onChange: function (value) { updateMapping(mapping.id, { events: value }) },
                }),

                mapping.events.indexOf('pull_request') !== -1
                  ? h('div', null,
                      h('div', { style: merge(S.label, { marginTop: '10px' }) }, 'PR 动作（留空 = 全部）'),
                      h(Chips, {
                        value: mapping.actions,
                        options: [['opened', '新建'], ['synchronized', '新提交'], ['reopened', '重新打开'], ['review_requested', '请求评审']],
                        onChange: function (value) { updateMapping(mapping.id, { actions: value }) },
                      }))
                  : null,

                h('div', { style: merge(S.row, { marginTop: '12px' }) },
                  h('button', {
                    type: 'button',
                    style: S.button,
                    disabled: busy === 'hook:' + mapping.id,
                    onClick: function () { installHook(mapping).catch(function () {}) },
                  }, hook ? '更新 webhook' : '安装 webhook'),
                  hook ? h('button', {
                    type: 'button',
                    style: S.button,
                    disabled: busy === 'send:' + mapping.id,
                    onClick: function () { testHook(mapping).catch(function () {}) },
                  }, '发送测试投递') : null,
                  hook ? h('button', {
                    type: 'button',
                    style: S.danger,
                    disabled: busy === 'del:' + mapping.id,
                    onClick: function () { removeHook(mapping).catch(function () {}) },
                  }, '删除 webhook') : null,
                  h('button', {
                    type: 'button',
                    style: S.danger,
                    onClick: function () {
                      setMappings(function (current) {
                        return current.filter(function (candidate) { return candidate.id !== mapping.id })
                      })
                    },
                  }, '移除映射')),

                hook
                  ? h('div', { style: merge(S.note, { color: C.dim }) },
                      'Gitea hook #' + hook.hookId + ' → ',
                      h('span', { style: S.mono }, hook.url))
                  : null)
            : null)
      }

      if (config === null) {
        return h('div', { style: S.page },
          h('div', { style: S.sub }, message ? message.text : '正在读取配置…'))
      }

      return h('div', { style: S.page },
        h('h1', { style: S.h1 }, 'Gitea 连接器'),
        h('p', { style: S.sub }, '连接私有化部署的 Gitea，把 webhook 事件变成只读评审会话。令牌与 webhook 密钥只保存在 Host 进程的凭据库中，不会回传浏览器。'),

        h('div', { style: S.card },
          h('div', { style: S.cardTitle }, '1 · 连接 Gitea'),
          h('div', { style: S.cardHint }, '填写 Gitea 地址与访问令牌。令牌需要仓库或组织的 webhook 管理权限。'),
          h('div', { style: S.row },
            h(Field, { label: 'Gitea 地址' },
              h(TextInput, { value: baseUrl, placeholder: 'https://gitea.example.com', onChange: setBaseUrl })),
            h(Field, { label: '访问令牌' },
              h(TextInput, {
                value: token,
                type: 'password',
                placeholder: tokenInfo && tokenInfo.configured ? '已配置（留空则不修改）' : '粘贴 token',
                onChange: setToken,
              }))),
          h('div', { style: merge(S.row, { marginTop: '10px' }) },
            h('button', {
              type: 'button',
              style: S.button,
              disabled: busy === 'test',
              onClick: function () { testConnection().catch(function () {}) },
            }, busy === 'test' ? '测试中…' : '测试连接'),
            probe ? h('span', { style: { color: C.success, fontSize: '12px' } },
              probe.version + ' · ' + probe.user.login + (probe.user.isAdmin ? ' · 管理员' : '')) : null)),

        h('div', { style: S.card },
          h('div', { style: S.cardTitle }, '2 · 对外可达地址'),
          h('div', { style: S.cardHint }, 'Gitea 要回调到 DSH 的 webhook 监听器。这里填 Gitea 能访问到的地址；端口由组成层固定（当前 3081，路径 /gitea）。'),
          h('div', { style: S.row },
            h(Field, { label: '回调基址' },
              h(TextInput, {
                value: publicBaseUrl,
                placeholder: 'https://hooks.example.com',
                onChange: setPublicBaseUrl,
              }))),
          config.credentials && config.credentials.secret && config.credentials.secret.configured
            ? h('div', { style: Object.assign({}, S.note, { color: C.dim }) }, 'webhook 密钥：已配置 ' + (secretInfo.masked || ''))
            : h('div', { style: Object.assign({}, S.note, { color: C.warn }) }, 'webhook 密钥：尚未生成（安装 webhook 时自动生成）')),

        h('div', { style: S.card },
          h('div', { style: S.cardTitle }, '3 · 评审机器人'),
          h('div', { style: S.cardHint }, '评审结论以这个账号的身份写回 PR。它需要仓库的 write 权限，令牌至少要 write:repository。留空则退回用上面的账号发表评论。'),
          h('div', { style: S.row },
            h(Field, { label: '机器人令牌' },
              h(TextInput, {
                value: botToken,
                type: 'password',
                placeholder: botTokenInfo && botTokenInfo.configured
                  ? '已配置（留空则不修改）'
                  : '粘贴 dsh-reviewer 的令牌',
                onChange: setBotToken,
              }))),
          h('div', { style: merge(S.note, { color: botTokenInfo && botTokenInfo.configured ? C.success : C.dim }) },
            botTokenInfo && botTokenInfo.configured
              ? '机器人令牌：已配置 ' + (botTokenInfo.masked || '')
              : '机器人令牌：未配置')),

        h('div', { style: S.card },
          h('div', { style: S.cardTitle }, '4 · 映射'),
          h('div', { style: S.cardHint }, '把组织或仓库映射到本地工作区。工作区模板支持 {owner}、{repo}、{full_name}；目录不存在时该事件会被跳过并记录日志。'),
          mappings.map(renderMapping),
          h('div', { style: S.row },
            h('button', {
              type: 'button',
              style: S.button,
              onClick: function () { setMappings(mappings.concat([emptyMapping()])) },
            }, '+ 添加映射'))),

        h('div', { style: S.row },
          h('button', {
            type: 'button',
            style: S.primary,
            disabled: busy === 'save',
            onClick: function () { save().catch(function () {}) },
          }, busy === 'save' ? '保存中…' : '保存配置')),

        message
          ? h('div', {
              style: {
                marginTop: '12px',
                fontSize: '12px',
                color: message.kind === 'error' ? C.error : (message.kind === 'warn' ? C.warn : C.success),
              },
            }, message.text)
          : null,

        h('div', { style: Object.assign({}, S.note, { color: C.dim }) },
          '配置文件：', h('span', { style: S.mono }, config.storePath)),

        renderPicker())
    }

    function apply(ctx) {
      var slots = ctx.slots
      uiWorkspace = ctx.uiWorkspace || null
      ctx.effect(function () {
        return slots.inject('settings.section', function () {
          return slots.register(
            { name: 'settings.section', id: PLUGIN_ID, order: 31, label: DISPLAY_NAME },
            function GiteaSettingsSection() { return h(GiteaSection) },
          )
        })
      }, 'gitea-connector: settings section')

      // Also render on the bundle's own page in Plugins, where users look first.
      ctx.effect(function () {
        return slots.inject('plugins.bundle.config', function () {
          return slots.register(
            { name: 'plugins.bundle.config', key: 'dsh-gitea-connector' },
            function GiteaBundleConfig() { return h(GiteaSection) },
          )
        })
      }, 'gitea-connector: bundle config')
    }

    exports.apply = apply
    exports.inject = ['slots', 'uiWorkspace']
    return module.exports
  },
})
