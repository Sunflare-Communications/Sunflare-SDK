-- ==SunflarePlugin==
-- @id quote-message
-- @name Quote Message
-- @version 1.0.0
-- @author Sunflare
-- @description Right-click a message to quote it in your reply.
-- @permission messages
-- ==/SunflarePlugin==

sunflare.addContextMenuItem({ id = 'quote', label = 'Quote message' })

sunflare.onClick('quote', function(ev)
  local m = ev.message
  if not m then
    sunflare.toast('Turn on "Read a message" for Quote Message in Settings > Plugins to use this.')
    return
  end
  local who = m.author and (m.author.displayName or m.author.username) or 'Someone'
  local lines = { who .. ' said:' }
  for line in (m.text or ''):gmatch('[^\n]+') do
    lines[#lines + 1] = '> ' .. line
  end
  sunflare.composer.insert(table.concat(lines, '\n') .. '\n')
end)
