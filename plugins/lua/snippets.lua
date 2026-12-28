-- ==SunflarePlugin==
-- @id snippets
-- @name Snippets
-- @version 1.1.0
-- @author Sunflare
-- @description Save bits of text and drop them into the message box with one click.
-- ==/SunflarePlugin==

-- Shows off storage, settings, a panel and the message box. It needs no permission: it only ever writes to the
-- message box, never reads it.

local MOST = 50 -- a panel holds 60 blocks

sunflare.settings.define({
  { key = 'addSpace', type = 'toggle', label = 'Add a space after each snippet', default = true },
  { key = 'closeAfter', type = 'toggle', label = 'Close the panel after inserting', default = true },
})

local snippets = sunflare.storage.get('snippets') or {}
local draft = ''

local function panel(emptyBox)
  local blocks = {}
  local function add(block) blocks[#blocks + 1] = block end
  if #snippets == 0 then
    add({ type = 'text', text = 'No snippets yet. Add one below.', muted = true })
  end
  for i, text in ipairs(snippets) do
    local label = #text > 36 and text:sub(1, 36) .. '...' or text
    add({ type = 'row', children = {
      { type = 'button', id = 'use:' .. i, label = label, style = 'primary' },
      { type = 'button', id = 'delete:' .. i, label = 'Delete' },
    } })
  end
  add({ type = 'divider' })
  -- reset empties the box even while someone is typing in it
  add({ type = 'input', id = 'new', label = 'New snippet', placeholder = 'Type it and press Enter', value = draft, maxLength = 500, reset = emptyBox })
  add({ type = 'button', id = 'save', label = 'Save Snippet' })
  return { title = 'Snippets', blocks = blocks }
end

-- sunflare.array: an empty table would do for an object too, so this says it's a list
local function keep(emptyBox)
  sunflare.storage.set('snippets', sunflare.array(snippets))
  sunflare.ui.updatePanel(panel(emptyBox))
end

local function save()
  local text = draft:match('^%s*(.-)%s*$')
  if text == '' then return end
  if #snippets >= MOST then
    sunflare.toast('There is room for ' .. MOST .. ' snippets. Delete one first.')
    return
  end
  snippets[#snippets + 1] = text
  draft = ''
  keep(true)
end

sunflare.addComposerButton({ id = 'snippets', icon = 'note', title = 'Snippets' })
sunflare.onClick('snippets', function() sunflare.ui.showPanel(panel(false)) end)

sunflare.ui.onPanelEvent(function(ev)
  if ev.id == 'new' then
    draft = ev.value or ''
    if ev.type == 'submit' then save() end
    return
  end
  if ev.type ~= 'click' then return end
  if ev.id == 'save' then return save() end

  local action, i = ev.id:match('^(%a+):(%d+)$')
  local text = snippets[tonumber(i)]
  if not text then return end
  if action == 'use' then
    local prefs = sunflare.settings.get()
    sunflare.composer.insert(prefs.addSpace and text .. ' ' or text)
    if prefs.closeAfter then sunflare.ui.closePanel() end
  else
    table.remove(snippets, tonumber(i))
    keep(false)
  end
end)
