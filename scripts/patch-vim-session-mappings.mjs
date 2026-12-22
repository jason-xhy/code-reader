// Adapt the locked Vim core without changing the installed dependency.
export function patchVimSessionMappings(source) {
  function replace(original, next) {
    if (source.split(original).length !== 2) {
      throw new Error('Recheck Vim session mappings after upgrading codemirror-vim-core');
    }
    source = source.replace(original, () => next);
  }

  const aliases = [
    ['nunmap', 'nun', 'unmap', 'normal'],
    ['iunmap', 'iu', 'unmap', 'insert'],
    ['vunmap', 'vu', 'unmap', 'visual'],
    ['ounmap', 'ou', 'unmap', 'operatorPending'],
    ['xunmap', 'xu', 'unmap', 'visual'],
    ['xmap', 'xm', 'map', 'visual'],
    ['xnoremap', 'xn', 'map', 'visual', true],
    ['xmapclear', 'xmapc', 'mapclear', 'visual'],
  ];
  const registrations = aliases.map(([name, shortName]) =>
    `    { name: '${name}', shortName: '${shortName}' },`).join('\n');
  replace("    { name: 'unmap' },", "    { name: 'unmap' },\n" + registrations);

  // The embedded engine has Visual mode, but no separate Select mode.
  const handlers = aliases.map(([name, , method, mode, nonRecursive]) => {
    const call = method === 'mapclear'
      ? `vimApi.mapclear('${mode}')`
      : `this.${method}(cm, params, '${mode}'${nonRecursive ? ', true' : ''})`;
    return `    ${name}: function(cm, params) { ${call}; },`;
  }).join('\n');
  replace('    unmap: function(cm, params, ctx) {', handlers + '\n    unmap: function(cm, params, ctx) {');

  replace('  var vimApi = {', `  var exMapModes = ['normal', 'visual', 'operatorPending'];
  function exMapMatchesMode(mapping, context) {
    return context ? mapping.context === context : exMapModes.indexOf(mapping.context) !== -1;
  }

  var vimApi = {`);

  const clearStart = source.indexOf('    mapclear: function(ctx) {');
  const clearEnd = source.indexOf('    langmap: updateLangmap,', clearStart);
  if (clearStart < 0 || clearEnd < 0) throw new Error('Unable to locate Vim mapclear');
  replace(source.slice(clearStart, clearEnd), `    mapclear: function(ctx) {
      for (var i = defaultKeymap.length - defaultKeymapLength - 1; i >= 0; i--) {
        var mapping = defaultKeymap[i];
        if (exMapMatchesMode(mapping, ctx)) {
          defaultKeymap.splice(i, 1);
          removeUsedKeys(mapping.keys);
        }
      }
      if (!ctx) exCommandDispatcher.clearExAliases();
    },
`);

  // Ex aliases live outside the mode-specific key table. Keep the original
  // command across repeated alias definitions so removing the alias restores it.
  replace(`        var commandName = lhs.substring(1);
        if (rhs != ':' && rhs.charAt(0) == ':') {`, `        var commandName = lhs.substring(1);
        var existing = Object.prototype.hasOwnProperty.call(this.commandMap_, commandName)
          ? this.commandMap_[commandName] : undefined;
        var original = existing && existing.user ? existing.original : existing;
        if (rhs != ':' && rhs.charAt(0) == ':') {`);
  replace(`            user: true
          };
        }
      } else {
        // Key to key or ex mapping`, `            user: true
          };
        }
        this.commandMap_[commandName].original = original;
      } else {
        // Key to key or ex mapping`);
  replace(`          delete this.commandMap_[commandName];
          return true;`, `          var original = this.commandMap_[commandName].original;
          if (original) this.commandMap_[commandName] = original;
          else delete this.commandMap_[commandName];
          return true;`);
  replace(`    buildCommandMap_() {`, `    clearExAliases() {
      for (var name of Object.keys(this.commandMap_)) {
        if (this.commandMap_[name].user) this.unmap(':' + name);
      }
    }
    buildCommandMap_() {`);

  // Store each supported mode independently so scoped deletion can preserve
  // the other modes of a broad :map, and redefinition can replace one mode.
  replace(`        if (ctx) { mapping.context = ctx; }
        _mapCommand(mapping);`, `        var contexts = ctx ? [ctx] : exMapModes;
        for (var context of contexts) {
          this.unmap(lhs, context, true);
          _mapCommand(Object.assign({}, mapping, { context: context, sessionMap: true }));
        }`);

  replace('    unmap(lhs, ctx) {', '    unmap(lhs, ctx, sessionOnly) {');
  replace(`        var keys = lhs;
        for (var i = 0; i < defaultKeymap.length; i++) {
          if (keys == defaultKeymap[i].keys
              && defaultKeymap[i].context === ctx) {
            defaultKeymap.splice(i, 1);
            removeUsedKeys(keys);
            return true;
          }
        }`, `        var removed = false;
        for (var i = 0; i < defaultKeymap.length - defaultKeymapLength; i++) {
          var mapping = defaultKeymap[i];
          if (lhs === mapping.keys && exMapMatchesMode(mapping, ctx) &&
              (!sessionOnly || mapping.sessionMap)) {
            defaultKeymap.splice(i, 1);
            removeUsedKeys(lhs);
            if (!sessionOnly) return true;
            removed = true;
            i--;
          }
        }
        return removed;`);
  replace('!exCommandDispatcher.unmap(mapArgs[0], ctx)', '!exCommandDispatcher.unmap(mapArgs[0], ctx, true)');

  replace(`      var mapArgs = params.args;
      if (!mapArgs || mapArgs.length < 2) {
        if (cm) {
          showConfirm(cm, 'Invalid mapping: ' + params.input);
        }
        return;
      }`, `      var mapArgs = params.args || [];
      if (mapArgs.length < 2) {
        var prefix = mapArgs[0] || '';
        var modes = { normal: 'n', visual: 'x', operatorPending: 'o', insert: 'i' };
        var mappings = defaultKeymap.slice(0, defaultKeymap.length - defaultKeymapLength)
          .filter(function(mapping) {
            return mapping.sessionMap && exMapMatchesMode(mapping, ctx) && mapping.keys.indexOf(prefix) === 0;
          })
          .map(function(mapping) {
            return modes[mapping.context] + ' ' + mapping.keys + (mapping.noremap ? ' * ' : '   ') + mapping.toKeys;
          });
        if (cm) showConfirm(cm, mappings.join('\\n') || 'No mapping found', true);
        return;
      }`);
  return source;
}
