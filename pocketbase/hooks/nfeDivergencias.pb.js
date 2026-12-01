//
// pb_hooks — Monitor NF-e de Entrada (ENT-09) — ETAPA 3: Motor de Divergências.
// Endpoint XHR "POST /backend/v1/ciafal/nfe/divergencias" (FORA do namespace /api/).
//
// MODO DEMONSTRAÇÃO: a integração FCA (RFC/BAPI no SAP ECC) NÃO existe no HUB.
// A comparação NF-e × pedido SAP roda sobre os pedidos de demonstração
// (nfe_pedidos_sap, is_simulated=true) e NUNCA consulta o SAP real.
//
// O que faz de verdade (dado real do HUB, sobre dados demo):
//   1. Executa as 13 verificações da spec por item correlacionado.
//   2. Grava resultado em nfe_divergencias (compara com o que já existe:
//      remove as que desapareceram, cria as novas — nada duplicado).
//   3. Deriva os Pontos de Correção (nfe_pontos_correcao) das divergências.
//   4. Atualiza divergencias_resumo do documento (contagem por severidade).
//   5. Registra auditoria em nfe_logs (append-only, sem credenciais).
//
// IMPORTANTE (Goja/pb_hooks): nenhuma função de nível superior é chamada
// dentro dos callbacks — TODA a lógica vive DENTRO do callback do routerAdd.
//

routerAdd(
  'POST',
  '/backend/v1/ciafal/nfe/divergencias',
  (e) => {
    const dados = (() => {
      try {
        return e.requestInfo().body
      } catch (_) {
        return {}
      }
    })()

    // ---- Tolerâncias (nfe_config, chave 'divergencias'; defaults da spec) ----
    let tolQtdPct = 0.01 // 0,01 %
    let tolValor = 0.01 // R$ 0,01
    try {
      const cfg = app.findFirstRecordByFilter('nfe_config', `chave = "divergencias"`)
      if (cfg) {
        const q = Number(cfg.get('tol_qtd_percentual'))
        const v = Number(cfg.get('tol_valor_reais'))
        if (!isNaN(q)) tolQtdPct = q
        if (!isNaN(v)) tolValor = v
      }
    } catch (_) {}

    let usuario = ''
    try {
      if (e.auth) usuario = String(e.auth.get('email') || e.auth.id)
    } catch (_) {}

    const colLogs = app.findCollectionByNameOrId('nfe_logs')
    const colDiv = app.findCollectionByNameOrId('nfe_divergencias')
    const agora = new Date().toISOString().replace('T', ' ')

    // ---------------- Helpers (constantes locais — sem hoisting) ----------------

    const gravarLog = (obj) => {
      const log = new Record(colLogs)
      log.set('usuario', obj.usuario)
      log.set('empresa', obj.empresa)
      log.set('acao', obj.acao || 'VALIDAR_DIVERGENCIAS')
      log.set('nfe_numero', obj.nfeNumero)
      log.set('nfe_chave_acesso', obj.nfeChave)
      log.set('status_anterior', obj.statusAnterior || '')
      log.set('status_novo', obj.statusNovo || '')
      log.set('mensagem', obj.mensagem)
      log.set('detalhes_json', obj.detalhes || {})
      if (obj.quando) log.set('created', obj.quando)
      return app.save(log)
    }

    // Busca o item do pedido demo correspondente ao vínculo do item da NF.
    const pedidoDoItem = (nfeItemId) => {
      try {
        const vinc = app.findFirstRecordByFilter(
          'nfe_vinculos_pedido',
          `nfe_item = "${nfeItemId}" && vinculado = true`,
        )
        if (!vinc) return null
        try {
          return {
            vinc,
            ped: app.findFirstRecordByFilter(
              'nfe_pedidos_sap',
              `numero = "${vinc.get('pedido_numero')}" && item = "${vinc.get('pedido_item')}"`,
            ),
          }
        } catch (_) {
          return { vinc, ped: null } // vínculo aponta para pedido inexistente
        }
      } catch (_) {
        return null
      }
    }

    // Upsert de divergência: evita duplicar (mesma NF + código + item).
    const gravarDivergencia = (doc, d) => {
      const filtro =
        `nfe = "${doc.id}" && codigo = "${d.codigo}"` +
        (d.itemNumero > 0 ? ` && item_numero = ${d.itemNumero}` : '')
      let rec = null
      try {
        rec = app.findFirstRecordByFilter('nfe_divergencias', filtro)
      } catch (_) {
        rec = null
      }
      if (rec) {
        rec.set('tipo', d.tipo)
        rec.set('descricao', d.descricao)
        rec.set('campo', d.campo)
        rec.set('valor_nfe', d.valorNfe)
        rec.set('valor_sap', d.valorSap)
        rec.set('diferenca', d.diferenca)
        rec.set('correcao', d.correcao)
        rec.set('origem', 'Motor NF-e × Pedido SAP')
        rec.set('data_deteccao', agora)
        rec.set('pedido_numero', d.pedidoNumero)
        if (d.statusTratamento !== 'Tratada' && d.statusTratamento !== 'Justificada') {
          rec.set('status_tratamento', d.statusTratamento)
        }
        rec.set('is_simulated', doc.get('is_simulated') === true)
        app.save(rec)
        return { rec, criou: false }
      }
      const novo = new Record(colDiv)
      novo.set('nfe', doc.id)
      novo.set('tipo', d.tipo)
      novo.set('descricao', d.descricao)
      novo.set('origem', 'Motor NF-e × Pedido SAP')
      novo.set('data_deteccao', agora)
      novo.set('codigo', d.codigo)
      novo.set('campo', d.campo)
      novo.set('valor_nfe', d.valorNfe)
      novo.set('valor_sap', d.valorSap)
      novo.set('diferenca', d.diferenca)
      novo.set('correcao', d.correcao)
      novo.set('item_numero', d.itemNumero)
      novo.set('pedido_numero', d.pedidoNumero)
      novo.set('status_tratamento', d.statusTratamento || 'Pendente')
      novo.set('is_simulated', doc.get('is_simulated') === true)
      app.save(novo)
      return { rec: novo, criou: true }
    }

    // Upsert de Ponto de Correção derivado da divergência.
    const gravarPontoCorrecao = (doc, d) => {
      const col = app.findCollectionByNameOrId('nfe_pontos_correcao')
      let rec = null
      try {
        rec = app.findFirstRecordByFilter(
          'nfe_pontos_correcao',
          `nfe = "${doc.id}" && codigo = "${d.codigo}"` +
            (d.itemNumero > 0 ? ` && item_numero = ${d.itemNumero}` : ''),
        )
      } catch (_) {
        rec = null
      }
      if (rec && String(rec.get('status') || '') === 'Tratado') return // já tratado — não reabre
      if (rec && String(rec.get('status') || '') === 'Justificado') return
      if (!rec) {
        rec = new Record(col)
        rec.set('nfe', doc.id)
        rec.set('codigo', d.codigo)
        rec.set('item_numero', d.itemNumero)
        rec.set('is_simulated', doc.get('is_simulated') === true)
      }
      rec.set('tipo', d.descricao)
      rec.set('descricao', d.descricao)
      rec.set('severidade', d.tipo)
      rec.set('campo', d.campo)
      rec.set('sugestao', d.correcao)
      rec.set('responsavel', d.responsavel)
      rec.set('status', 'Aberto')
      app.save(rec)
    }

    // Remove divergências/pontos que deixaram de existir na reexecução.
    const removerDivergenciasAusentes = (doc, codigosAtuais) => {
      try {
        const todas = app.findRecordsByFilter('nfe_divergencias', `nfe = "${doc.id}"`, '', 0, 0)
        for (const d of todas) {
          const key = `${d.get('codigo')}|${d.get('item_numero') || 0}`
          const tratada =
            String(d.get('status_tratamento') || '') === 'Tratada' ||
            String(d.get('status_tratamento') || '') === 'Justificada'
          if (!codigosAtuais.has(key) && !tratada) app.delete(d)
        }
      } catch (_) {}
      try {
        const todas = app.findRecordsByFilter('nfe_pontos_correcao', `nfe = "${doc.id}"`, '', 0, 0)
        for (const p of todas) {
          const key = `${p.get('codigo')}|${p.get('item_numero') || 0}`
          const fechado =
            String(p.get('status') || '') === 'Tratado' ||
            String(p.get('status') || '') === 'Justificado'
          if (!codigosAtuais.has(key) && !fechado) app.delete(p)
        }
      } catch (_) {}
    }

    // ---------------- MOTOR: as 13 verificações ----------------
    // Retorna { divergencias: [...], codigosAtuais: Set }.
    const executarMotor = (doc) => {
      const itens = app.findRecordsByFilter('nfe_itens', `nfe = "${doc.id}"`, 'item', 0, 0)
      const res = []
      const codigosAtuais = new Set()
      const push = (d) => {
        res.push(d)
        codigosAtuais.add(`${d.codigo}|${d.itemNumero}`)
      }

      const statusNfe = String(doc.get('status') || '')
      const isSimulada = doc.get('is_simulated') === true

      // (12) NF cancelada — Bloqueante
      if (statusNfe === 'Cancelada') {
        push({
          codigo: 'nf_cancelada',
          tipo: 'Bloqueante',
          descricao: 'NF cancelada',
          campo: 'Status da NF-e',
          valorNfe: 'Cancelada',
          valorSap: 'Entrada permitida somente para NF autorizada',
          diferenca: 'Cancelamento na SEFAZ',
          correcao: 'NF cancelada — bloquear entrada',
          itemNumero: 0,
          pedidoNumero: '',
          responsavel: 'Fiscal',
          statusTratamento: 'Pendente',
        })
      }

      // (13) NF já lançada no SAP — Informativa (não impede; é registro)
      if (String(doc.get('entrada_sap_doc') || '') !== '') {
        push({
          codigo: 'nf_ja_lancada',
          tipo: 'Informativa',
          descricao: 'NF já lançada no SAP',
          campo: 'Entrada SAP',
          valorNfe: String(doc.get('entrada_sap_doc')),
          valorSap: 'Documento de entrada existente',
          diferenca: 'Duplicidade potencial',
          correcao: 'Confirmar se a entrada corresponde a esta NF antes de nova liberação',
          itemNumero: 0,
          pedidoNumero: '',
          responsavel: 'Compras',
          statusTratamento: 'Pendente',
        })
      }

      // (1) Fornecedor divergente e (11) CFOP incompatível — nível documento
      // (11) usa a parametrização de CFOP de entrada (parametrizacao_cfop).
      const cfopDoc = String(doc.get('cfop') || '').trim()
      if (cfopDoc) {
        let cfopOk = false
        try {
          const param = app.findFirstRecordByFilter(
            'parametrizacao_cfop',
            `cfop = "${cfopDoc}" && direcao = "entrada" && ativo = true`,
          )
          cfopOk = !!param
        } catch (_) {
          cfopOk = false
        }
        if (!cfopOk) {
          push({
            codigo: 'cfop_incompativel',
            tipo: 'Atenção',
            descricao: 'CFOP incompatível com regra configurada',
            campo: 'CFOP',
            valorNfe: cfopDoc,
            valorSap: 'CFOP de entrada parametrizado',
            diferenca: 'CFOP sem parametrização de entrada ativa',
            correcao: 'Parametrizar o CFOP na tela Parametrização de CFOPs ou corrigir a NF',
            itemNumero: 0,
            pedidoNumero: '',
            responsavel: 'Fiscal',
            statusTratamento: 'Pendente',
          })
        }
      }

      for (const it of itens) {
        const itemN = Number(it.get('item') || 0)
        const vincInfo = pedidoDoItem(String(it.id))
        const vinc = vincInfo && vincInfo.vinc ? vincInfo.vinc : null
        const ped = vincInfo && vincInfo.ped ? vincInfo.ped : null

        // (4) Pedido inexistente / (5) Item não encontrado
        if (vinc && !ped) {
          push({
            codigo: 'pedido_inexistente',
            tipo: 'Bloqueante',
            descricao: 'Pedido inexistente',
            campo: 'Pedido',
            valorNfe: `${vinc.get('pedido_numero')}/${vinc.get('pedido_item')}`,
            valorSap: 'Não localizado (demonstração)',
            diferenca: 'Pedido/itens não localizados',
            correcao: 'Pedido não localizado — selecionar pedido',
            itemNumero: itemN,
            pedidoNumero: String(vinc.get('pedido_numero') || ''),
            responsavel: 'Compras',
            statusTratamento: 'Pendente',
          })
          continue
        }

        // (3) Código inexistente no SAP e (2) Material divergente
        const codProd = String(it.get('codigo_produto_fornecedor') || '').trim()
        if (ped) {
          const matSap = String(ped.get('material_sap') || '')
            .trim()
            .toUpperCase()
          if (codProd && matSap && codProd.toUpperCase() !== matSap) {
            push({
              codigo: 'material_divergente',
              tipo: 'Bloqueante',
              descricao: 'Material divergente',
              campo: 'Material',
              valorNfe: codProd,
              valorSap: matSap,
              diferenca: 'Códigos diferentes',
              correcao: 'Material não correlacionado — vincular material',
              itemNumero: itemN,
              pedidoNumero: String(ped.get('numero') || ''),
              responsavel: 'Compras',
              statusTratamento: 'Pendente',
            })
          }
        } else if (codProd) {
          let existeSap = false
          try {
            existeSap = app.countRecords('nfe_pedidos_sap', `material_sap = "${codProd}"`) > 0
          } catch (_) {
            existeSap = false
          }
          if (!existeSap) {
            push({
              codigo: 'codigo_inexistente_sap',
              tipo: 'Bloqueante',
              descricao: 'Código inexistente no SAP',
              campo: 'Código do produto',
              valorNfe: codProd,
              valorSap: 'Não localizado (demonstração)',
              diferenca: 'Código sem cadastro',
              correcao: 'Material não correlacionado — vincular material',
              itemNumero: itemN,
              pedidoNumero: '',
              responsavel: 'Cadastro',
              statusTratamento: 'Pendente',
            })
          }
        }

        if (!ped) continue // demais verificações exigem pedido correlacionado

        const pedidoN = String(ped.get('numero') || '')
        const statusItem = String(ped.get('status_item') || '')

        // (6) Pedido bloqueado ou encerrado — Bloqueante
        if (statusItem === 'Encerrado' || statusItem === 'Bloqueado') {
          push({
            codigo: 'pedido_bloqueado',
            tipo: 'Bloqueante',
            descricao: 'Pedido bloqueado ou encerrado',
            campo: 'Status do pedido',
            valorNfe: statusItem,
            valorSap: 'Pedido liberado para recebimento',
            diferenca: `Status ${statusItem}`,
            correcao: 'Verificar status do pedido no SAP antes da entrada',
            itemNumero: itemN,
            pedidoNumero: pedidoN,
            responsavel: 'Compras',
            statusTratamento: 'Pendente',
          })
        }

        // (7) Quantidade maior que saldo — Bloqueante (com tolerância %)
        const qtdNf = Number(it.get('quantidade') || 0)
        const qtdPed = Number(ped.get('quantidade_pedida') || 0)
        const qtdRec = Number(ped.get('quantidade_recebida') || 0)
        const saldo = qtdPed - qtdRec
        const tolQtdAbs = (qtdPed * tolQtdPct) / 100
        if (qtdNf > saldo + tolQtdAbs) {
          push({
            codigo: 'qtd_maior_saldo',
            tipo: 'Bloqueante',
            descricao: 'Quantidade maior que saldo',
            campo: 'Quantidade',
            valorNfe: String(qtdNf),
            valorSap: `Saldo ${saldo} (${qtdPed} - ${qtdRec})`,
            diferenca: `+${(qtdNf - saldo).toFixed(2)}`,
            correcao: 'Quantidade acima do saldo — verificar pedido',
            itemNumero: itemN,
            pedidoNumero: pedidoN,
            responsavel: 'Compras',
            statusTratamento: 'Pendente',
          })
        }

        // (8) Unidade divergente — Atenção
        const undNf = String(it.get('unidade') || '')
          .trim()
          .toUpperCase()
        const undSap = String(ped.get('unidade') || '')
          .trim()
          .toUpperCase()
        if (undNf && undSap && undNf !== undSap) {
          push({
            codigo: 'unidade_divergente',
            tipo: 'Atenção',
            descricao: 'Unidade divergente',
            campo: 'Unidade',
            valorNfe: undNf,
            valorSap: undSap,
            diferenca: `${undNf} × ${undSap}`,
            correcao: 'Conferir unidade de medida e fator de conversão no pedido',
            itemNumero: itemN,
            pedidoNumero: pedidoN,
            responsavel: 'Compras',
            statusTratamento: 'Pendente',
          })
        }

        // (9) Preço unitário divergente — Atenção (com tolerância R$)
        const precoNf = Number(it.get('valor_unitario') || 0)
        const precoSap = Number(ped.get('preco_unitario') || 0)
        if (Math.abs(precoNf - precoSap) > tolValor) {
          push({
            codigo: 'preco_divergente',
            tipo: 'Atenção',
            descricao: 'Preço unitário divergente',
            campo: 'Preço unitário',
            valorNfe: String(precoNf.toFixed(2)),
            valorSap: String(precoSap.toFixed(2)),
            diferenca: (precoNf - precoSap).toFixed(2),
            correcao: 'Valor divergente — encaminhar para conferência de Compras',
            itemNumero: itemN,
            pedidoNumero: pedidoN,
            responsavel: 'Compras',
            statusTratamento: 'Pendente',
          })
        }

        // (10) Valor total divergente — Atenção (com tolerância R$)
        const totNf = Number(it.get('valor_total') || 0)
        const totSap = precoSap * qtdNf
        if (Math.abs(totNf - totSap) > tolValor) {
          push({
            codigo: 'valor_total_divergente',
            tipo: 'Atenção',
            descricao: 'Valor total divergente',
            campo: 'Valor total',
            valorNfe: String(totNf.toFixed(2)),
            valorSap: String(totSap.toFixed(2)),
            diferenca: (totNf - totSap).toFixed(2),
            correcao: 'Valor divergente — encaminhar para conferência de Compras',
            itemNumero: itemN,
            pedidoNumero: pedidoN,
            responsavel: 'Compras',
            statusTratamento: 'Pendente',
          })
        }

        // (1) Fornecedor divergente — por item (código do fornecedor do pedido)
        const fornDoc = String(doc.get('fornecedor_codigo') || '').trim()
        const fornPed = String(ped.get('fornecedor_codigo') || '').trim()
        if (fornDoc && fornPed && fornDoc !== fornPed) {
          push({
            codigo: 'fornecedor_divergente',
            tipo: 'Bloqueante',
            descricao: 'Fornecedor divergente',
            campo: 'Fornecedor',
            valorNfe: fornDoc,
            valorSap: fornPed,
            diferenca: 'Códigos diferentes',
            correcao: 'Fornecedor não localizado — verificar cadastro SAP',
            itemNumero: itemN,
            pedidoNumero: pedidoN,
            responsavel: 'Cadastro',
            statusTratamento: 'Pendente',
          })
        }
      }

      // (5b) Item sem nenhum vínculo e sem pedido informado → pendência de
      // correlação (tratada pela Etapa 2; aqui vira ponto de correção leve).
      for (const it of itens) {
        const temPedido =
          String(it.get('pedido_sap') || '') !== '' ||
          String(it.get('pedido_informado_xml') || '') !== ''
        const itemN = Number(it.get('item') || 0)
        const key = `sem_correlacao|${itemN}`
        if (!temPedido) {
          push({
            codigo: 'sem_correlacao',
            tipo: 'Informativa',
            descricao: 'Item não encontrado',
            campo: 'Correlação',
            valorNfe: `Item ${itemN}`,
            valorSap: 'Sem pedido vinculado',
            diferenca: 'Sem correlação NF-e × pedido',
            correcao: 'Correlacionar o item a um pedido SAP (Etapa 2)',
            itemNumero: itemN,
            pedidoNumero: '',
            responsavel: 'Compras',
            statusTratamento: 'Pendente',
          })
        }
        // item passou a ter pedido — o cleanup geral remove a pendência antiga.
      }

      // Recebimento físico pendente — ponto de correção (Informativa).
      const status = String(doc.get('status') || '')
      if (
        (status === 'NF-e Nova' || status === 'Aguardando Recebimento') &&
        String(doc.get('data_recebimento') || '') === ''
      ) {
        push({
          codigo: 'recebimento_pendente',
          tipo: 'Informativa',
          descricao: 'Recebimento pendente',
          campo: 'Recebimento físico',
          valorNfe: 'Não recebida',
          valorSap: 'Entrada exige recebimento',
          diferenca: 'Pendente',
          correcao: 'Recebimento pendente — registrar recebimento físico',
          itemNumero: 0,
          pedidoNumero: '',
          responsavel: 'Recebimento',
          statusTratamento: 'Pendente',
        })
      }

      return { divergencias: res, codigosAtuais }
    }

    // ---------------- Execução por NF ----------------
    const processarNfe = (doc) => {
      const motor = executarMotor(doc)
      let criados = 0
      for (const d of motor.divergencias) {
        const r = gravarDivergencia(doc, d)
        if (r.criou) criados++
        gravarPontoCorrecao(doc, d)
      }
      removerDivergenciasAusentes(doc, motor.codigosAtuais)

      // Resumo por severidade (coluna Divergência do grid).
      let bloqueantes = 0
      let atencao = 0
      let informativas = 0
      try {
        const todas = app.findRecordsByFilter('nfe_divergencias', `nfe = "${doc.id}"`, '', 0, 0)
        for (const d of todas) {
          const st = String(d.get('status_tratamento') || '')
          if (st === 'Tratada' || st === 'Justificada') continue
          const t = String(d.get('tipo') || '')
          if (t === 'Bloqueante') bloqueantes++
          else if (t === 'Atenção') atencao++
          else informativas++
        }
      } catch (_) {}
      doc.set('divergencias_resumo', {
        bloqueantes,
        atencao,
        informativas,
        atualizado_em: agora,
      })
      doc.set('divergencia_validada_em', agora)
      const temDiverg = bloqueantes + atencao > 0
      doc.set('tem_divergencia', temDiverg)
      doc.set('alertas_count', bloqueantes + atencao + informativas)
      if (
        temDiverg &&
        ['NF-e Nova', 'Recebida', 'Aguardando Recebimento', 'Aguardando Vinculação SAP'].includes(
          String(doc.get('status') || ''),
        )
      ) {
        doc.set('status', 'Com Divergência')
      }
      app.save(doc)

      gravarLog({
        usuario,
        empresa: String(doc.get('empresa') || 'Ciafal'),
        nfeNumero: String(doc.get('numero') || ''),
        nfeChave: String(doc.get('chave_acesso') || ''),
        statusAnterior: String(doc.get('status') || ''),
        statusNovo: String(doc.get('status') || ''),
        mensagem:
          `Motor de divergências executado (demonstração): ${bloqueantes} bloqueante(s), ` +
          `${atencao} atenção, ${informativas} informativa(s); ${criados} nova(s).`,
        detalhes: {
          demo: doc.get('is_simulated') === true,
          tolerancias: { qtd_percentual: tolQtdPct, valor_reais: tolValor },
          resumo: { bloqueantes, atencao, informativas },
        },
        quando: agora,
      })

      return {
        nfe_id: doc.id,
        numero: String(doc.get('numero') || ''),
        bloqueantes,
        atencao,
        informativas,
        criados,
        liberada_para_entrada: bloqueantes === 0,
      }
    }

    // ---------------- Entrada: uma NF ou lote ----------------
    const ids = Array.isArray(dados.nfe_ids) ? dados.nfe_ids.map(String) : []
    const nfeUnica = String(dados.nfe_id || '').trim()
    if (nfeUnica && !ids.includes(nfeUnica)) ids.unshift(nfeUnica)
    if (ids.length === 0) {
      return e.json(400, {
        sucesso: false,
        mensagem: 'Informe nfe_id ou nfe_ids (lote).',
      })
    }

    const resultados = []
    const erros = []
    for (const id of ids) {
      let doc = null
      try {
        doc = app.findRecordById('nfe_documentos', id)
      } catch (_) {
        erros.push({ nfe_id: id, erro: 'NF-e não encontrada.' })
        continue
      }
      try {
        resultados.push(processarNfe(doc))
      } catch (err) {
        erros.push({ nfe_id: id, erro: String(err && err.message ? err.message : err) })
      }
    }

    return e.json(200, {
      sucesso: erros.length === 0,
      modo: 'demonstracao',
      tolerancias: { qtd_percentual: tolQtdPct, valor_reais: tolValor },
      mensagem:
        resultados.length > 0
          ? `Motor de divergências executado para ${resultados.length} NF-e (dados de demonstração).`
          : 'Nenhuma NF-e processada.',
      resultados,
      erros,
      usuario,
    })
  },
  $apis.requireAuth(),
)
