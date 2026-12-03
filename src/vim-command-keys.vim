" The terminal forwards these codes only while a Visual Command mapping is active.
if !exists('##ModeChanged') || !exists('*echoraw')
  finish
endif

execute 'set <t_zC>=' . nr2char(27) . '[195~'
execute 'set <t_zX>=' . nr2char(27) . '[196~'
xmap <t_zC> <D-c>
xmap <t_zX> <D-x>

let s:command_keys = ''
function! s:report_command_keys() abort
  let keys = ''
  if index(['v', 'V', "\<C-v>"], mode(1)) >= 0
    let keys .= empty(maparg('<D-c>', 'x')) ? '' : 'c'
    let keys .= empty(maparg('<D-x>', 'x')) ? '' : 'x'
  endif
  if s:command_keys !=# keys
    let s:command_keys = keys
    call echoraw("\e]9051;" . keys . "\x07")
  endif
endfunction

augroup CodeReaderCommandKeys
  autocmd!
  autocmd ModeChanged,BufEnter * call <SID>report_command_keys()
augroup END
