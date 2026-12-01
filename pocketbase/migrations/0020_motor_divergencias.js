//
// Migration 0020 — Monitor NF-e ETAPA 3: Motor de Divergências.
//
// 1. nfe_config: campos de tolerância (quantidade % e valor R$) com defaults
//    da spec (0,01 % / R$ 0,01) e chave 'divergencias' semeada se ausente.
// 2. nfe_divergencias: colunas do painel detalhado (campo, valor NF-e, valor
//    SAP, diferença, correção, item, pedido, severidade, status tratamento).
// 3. Coleção nfe_pontos_correcao (nova) — aba "Pontos de Correção" do detalhe.
// 4. nfe_documentos: divergencias_resumo (JSON) + divergencia_validada_em.
// 5. Regras de acesso: leitura para autenticados; escrita apenas por hooks
//    (superuser) e o tratamento de divergências/pontos passa pelo hook.
//

migrate(
  (app) => {
    const AUT = "@request.auth.id != ''" // leitura: autenticados; escrita: só hooks/superuser
    // ---------- 1. nfe_config: tolerâncias ----------
    const colCfg = app.findCollectionByNameOrId('nfe_config')
    if (!colCfg.fields.getByName('tol_qtd_percentual')) {
      colCfg.fields.add(new NumberField({ name: 'tol_qtd_percentual', onlyInt: false }))
    }
    if (!colCfg.fields.getByName('tol_valor_reais')) {
      colCfg.fields.add(new NumberField({ name: 'tol_valor_reais', onlyInt: false }))
    }
    if (!colCfg.fields.getByName('editavel_por')) {
      colCfg.fields.add(
        new SelectField({
          name: 'editavel_por',
          maxSelect: 1,
          values: ['administrador', 'fiscal', 'compras'],
        }),
      )
    }
    app.save(colCfg)

    // Registro de configuração de divergências (idempotente)
    try {
      app.findFirstRecordByFilter('nfe_config', `chave = "divergencias"`)
    } catch (_) {
      const cfg = new Record(colCfg)
      cfg.set('chave', 'divergencias')
      cfg.set('descricao', 'Tolerâncias do motor de divergências NF-e × pedido SAP')
      cfg.set('valor', JSON.stringify({ qtd_percentual: 0.01, valor_reais: 0.01 }))
      cfg.set('tol_qtd_percentual', 0.01) // 0,01 %
      cfg.set('tol_valor_reais', 0.01) // R$ 0,01
      cfg.set('editavel_por', 'administrador')
      cfg.set('is_simulated', false)
      app.save(cfg)
    }

    // ---------- 2. nfe_divergencias: colunas do painel ----------
    const colDiv = app.findCollectionByNameOrId('nfe_divergencias')
    const novosCamposDiv = [
      { name: 'codigo', type: 'text' },
      { name: 'campo', type: 'text' },
      { name: 'valor_nfe', type: 'text' },
      { name: 'valor_sap', type: 'text' },
      { name: 'diferenca', type: 'text' },
      { name: 'correcao', type: 'text' },
      { name: 'item_numero', type: 'number' },
      { name: 'pedido_numero', type: 'text' },
      {
        name: 'status_tratamento',
        type: 'select',
        values: ['Pendente', 'Tratada', 'Justificada'],
        maxSelect: 1,
      },
    ]
    for (const c of novosCamposDiv) {
      if (colDiv.fields.getByName(c.name)) continue
      if (c.type === 'number') {
        colDiv.fields.add(new NumberField({ name: c.name, onlyInt: false }))
      } else if (c.type === 'select') {
        colDiv.fields.add(new SelectField({ name: c.name, values: c.values, maxSelect: 1 }))
      } else {
        colDiv.fields.add(new TextField({ name: c.name }))
      }
    }
    app.save(colDiv)

    // ---------- 3. nfe_pontos_correcao (nova coleção) ----------
    let colPc
    try {
      colPc = app.findCollectionByNameOrId('nfe_pontos_correcao')
    } catch (_) {
      colPc = new Collection({
        type: 'base',
        name: 'nfe_pontos_correcao',
        listRule: AUT,
        viewRule: AUT,
        createRule: null,
        updateRule: null,
        deleteRule: null,
        fields: [
          new TextField({ name: 'nfe' }),
          new TextField({ name: 'tipo' }),
          new TextField({ name: 'descricao' }),
          new SelectField({
            name: 'severidade',
            values: ['Informativa', 'Atenção', 'Bloqueante'],
            maxSelect: 1,
          }),
          new TextField({ name: 'campo' }),
          new TextField({ name: 'sugestao' }),
          new TextField({ name: 'responsavel' }),
          new SelectField({
            name: 'status',
            values: ['Aberto', 'Tratado', 'Justificado'],
            maxSelect: 1,
          }),
          new TextField({ name: 'resolvido_por' }),
          new TextField({ name: 'resolvido_em' }),
          new TextField({ name: 'justificativa' }),
          new NumberField({ name: 'item_numero', onlyInt: false }),
          new TextField({ name: 'codigo' }),
          new BoolField({ name: 'is_simulated' }),
        ],
      })
      app.save(colPc)
    }

    // ---------- 4. nfe_documentos: resumo de divergências ----------
    const colDoc = app.findCollectionByNameOrId('nfe_documentos')
    if (!colDoc.fields.getByName('divergencias_resumo')) {
      colDoc.fields.add(new JSONField({ name: 'divergencias_resumo', maxSize: 2000000 }))
    }
    if (!colDoc.fields.getByName('divergencia_validada_em')) {
      colDoc.fields.add(new TextField({ name: 'divergencia_validada_em' }))
    }
    if (!colDoc.fields.getByName('tem_divergencia')) {
      colDoc.fields.add(new BoolField({ name: 'tem_divergencia' }))
    }
    if (!colDoc.fields.getByName('alertas_count')) {
      colDoc.fields.add(new NumberField({ name: 'alertas_count', onlyInt: true }))
    }
    app.save(colDoc)
  },
  (app) => {
    // rollback — remove o que a etapa adicionou
    try {
      app.delete(app.findCollectionByNameOrId('nfe_pontos_correcao'))
    } catch (_) {}
    try {
      const colDoc = app.findCollectionByNameOrId('nfe_documentos')
      for (const nome of [
        'divergencias_resumo',
        'divergencia_validada_em',
        'tem_divergencia',
        'alertas_count',
      ]) {
        if (colDoc.fields.getByName(nome)) colDoc.fields.removeByName(nome)
      }
      app.save(colDoc)
    } catch (_) {}
    try {
      const colCfg = app.findCollectionByNameOrId('nfe_config')
      for (const nome of ['tol_qtd_percentual', 'tol_valor_reais', 'editavel_por']) {
        if (colCfg.fields.getByName(nome)) colCfg.fields.removeByName(nome)
      }
      app.save(colCfg)
    } catch (_) {}
  },
)
