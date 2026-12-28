-- ==SunflarePlugin==
-- @id hello-helios
-- @name Hello from Helios
-- @version 1.0.0
-- @author Sunflare
-- @description A composer button that says hello and counts how often it has.
-- ==/SunflarePlugin==

sunflare.addComposerButton({ id = 'hello', icon = 'smile', title = 'Say hello' })

-- A request reads like a plain call: the handler waits for the host's answer without blocking anything else.
sunflare.onClick('hello', function(ev)
  local count = (sunflare.storage.get('count') or 0) + 1
  sunflare.storage.set('count', count)
  sunflare.composer.insert('Hello from Lua! (' .. count .. ')')
  sunflare.toast('Said hello ' .. count .. (count == 1 and ' time' or ' times'))
end)

-- print goes to the host's log, not to the chat.
print('hello-helios loaded, plugin API ' .. sunflare.apiVersion)
