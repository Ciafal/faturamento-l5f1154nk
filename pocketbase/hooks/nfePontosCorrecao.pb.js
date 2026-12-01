//
// pb_hooks — Monitor NF-e de Entrada (ENT-09) — ETAPA 3: tratamento de Pontos
// de Correção. Endpoint "POST /backend/v1/ciafal/nfe/pontos-correcao".
//
// Regras da spec:
//   • Marcar como Tratado SOMENTE quando a condição de resolução for atendida
//     (reexecuta o motor e confere se a divergência persiste);
//   • Ou Justificado, exigindo justificativa + usuário ADMINISTRADOR;
//   • Auditoria ANTES/DEPOIS em nfe_logs (append-only, sem credenciais);
//   • Ao resolver o último Bloqueante, devolve liberada_para_entrada=true
//     (o mecanismo de bloqueio da Etapa 5 consulta nfe_divergencias).
//
routerAdd(
  'POST',
  '/backend/v1/ciafal/nfe/pontos-correcao',
  (e) => {
    const dados = (() => {
      try {
        return e.requestInfo().body
      } catch (_) {
        return {}
      }
    })()

    const pontoId = String(dados.ponto_id || '').trim()
    const acao = String(dados.acao || '').trim() // 'tratar' | 'justificar'
    const justificativa = String(dados.justificativa || '').trim()

    if (!pontoId || (acao !== 'tratar' && acao !== 'justificar')) {
      return e.json(400, {
        sucesso: false,
        mensagem: 'Informe ponto_id e acao ("tratar" ou "justificar").',
      })
    }
    if (acao === 'justificar' && justificativa.length < 15) {
      return e.json(400, {
        sucesso: false,
        mensagem: 'Justificativa obrigatória (mínimo 15 caracteres) para fechar sem tratar.',
      })
    }

    // Só administradores autorizados podem justificar.
    let isAdmin = false
    let usuario = ''
    try {
      if (e.auth) {
        usuario = String(e.auth.get('email') || e.auth.id)
        isAdmin = e.auth.get('role') === 'admin' || e.auth.get('papel') === 'admin'
      }
    } catch (_) {}
    if (acao === 'justificar' && !isAdmin) {
      return e.json(403, {
        sucesso: false,
        mensagem: 'Somente administrador pode justificar fechamento sem tratamento.',
      })
    }

    // ---- Ponto existe? ----
    let ponto
    try {
      ponto = app.findRecordById('nfe_pontos_correcao', pontoId)
    } catch (_) {
      return e.json(404, { sucesso: false, mensagem: 'Ponto de correção não encontrado.' })
    }
    if (String(ponto.get('status') || '') !== 'Aberto') {
      return e.json(409, {
        sucesso: false,
        mensagem: 'Ponto de correção já está fechado.',
      })
    }
    const nfeId = String(ponto.get('nfe') || '')

    // ---- Condição de resolução: a divergência ainda existe? ----
    let divergenciaAberta = null
    try {
      divergenciaAberta = app.findFirstRecordByFilter(
        'nfe_divergencias',
        `nfe = "${nfeId}" && codigo = "${ponto.get('codigo')}" && ` +
          (Number(ponto.get('item_numero') || 0) > 0
            ? `item_numero = ${Number(ponto.get('item_numero'))}`
            : 'item_numero = 0'),
      )
    } catch (_) {
      divergenciaAberta = null
    }
    const condicaoAtendida = !divergenciaAberta

    const antes = {
      status: String(ponto.get('status') || ''),
      codigo: String(ponto.get('codigo') || ''),
      campo: String(ponto.get('campo') || ''),
    }

    let novoStatus = ''
    let mensagem = ''
    if (acao === 'tratar') {
      if (!condicaoAtendida) {
        return e.json(409, {
          sucesso: false,
          mensagem:
            'A condição de resolução não foi atendida: a divergência correspondente continua ativa. Resolva a divergência (ou use Justificar com administrador).',
          condicao_resolucao_atendida: false,
        })
      }
      novoStatus = 'Tratado'
      mensagem = `Ponto de correção tratado — condição de resolução atendida (${antes.campo}).`
    } else {
      novoStatus = 'Justificado'
      mensagem = `Ponto de correção justificado por administrador. Justificativa: ${justificativa}`
      ponto.set('justificativa', justificativa)
    }

    ponto.set('status', novoStatus)
    ponto.set('resolvido_por', usuario)
    ponto.set('resolvido_em', new Date().toISOString().replace('T', ' '))
    app.save(ponto)

    // ---- Auditoria append-only (sem credenciais) ----
    try {
      const colLogs = app.findCollectionByNameOrId('nfe_logs')
      const log = new Record(colLogs)
      log.set('usuario', usuario)
      log.set('empresa', String(ponto.get('is_simulated') === true ? 'Ciafal (demo)' : 'Ciafal'))
      log.set('acao', acao === 'tratar' ? 'PONTO_TRATADO' : 'PONTO_JUSTIFICADO')
      log.set('nfe_numero', '')
      log.set('nfe_chave_acesso', '')
      log.set('status_anterior', antes.status)
      log.set('status_novo', novoStatus)
      log.set('mensagem', mensagem)
      log.set('detalhes_json', { ponto_id: pontoId, antes, campo: antes.campo })
      app.save(log)
    } catch (_) {}

    // ---- Recalcula o bloqueio da NF (consulta do mecanismo Etapa 5) ----
    let bloqueantes = 0
    try {
      bloqueantes = app.countRecords(
        'nfe_divergencias',
        `nfe = "${nfeId}" && tipo = "Bloqueante" && status_tratamento != "Tratada" && status_tratamento != "Justificada"`,
      )
    } catch (_) {}

    // Se a condição foi atendida, fecha também a divergência correspondente.
    if (condicaoAtendida && divergenciaAberta) {
      divergenciaAberta.set('status_tratamento', acao === 'tratar' ? 'Tratada' : 'Justificada')
      if (acao === 'justificar') divergenciaAberta.set('justificativa', justificativa)
      try {
        app.save(divergenciaAberta)
        bloqueantes = app.countRecords(
          'nfe_divergencias',
          `nfe = "${nfeId}" && tipo = "Bloqueante" && status_tratamento != "Tratada" && status_tratamento != "Justificada"`,
        )
      } catch (_) {}
    }

    return e.json(200, {
      sucesso: true,
      mensagem,
      ponto_id: pontoId,
      status: novoStatus,
      condicao_resolucao_atendida: condicaoAtendida,
      divergencias_bloqueantes_restantes: bloqueantes,
      liberada_para_entrada: bloqueantes === 0,
      usuario,
    })
  },
  $apis.requireAuth(),
)
