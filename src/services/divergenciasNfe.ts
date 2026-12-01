// Serviço do Motor de Divergências (ETAPA 3) — Monitor NF-e de Entrada.
// Chama o hook pb_hooks (rota FORA do /api/, padrão /backend/v1/ciafal/...).
// MODO DEMONSTRAÇÃO: o SAP real (FCA/RFC-BAPI) não existe — o motor compara a
// NF-e com os pedidos demo de nfe_pedidos_sap e NUNCA lança nada no SAP.
import pb from '@/lib/pocketbase/client'
import type {
  NfeDivergenciaDetalhe,
  NfePontoCorrecao,
  PayloadTratarPonto,
  RespostaMotorDivergencias,
} from '@/types/monitorNfe'

export const COLECAO_NFE_PONTOS = 'nfe_pontos_correcao'
export const ROTA_MOTOR_DIVERGENCIAS = '/backend/v1/ciafal/nfe/divergencias'
export const ROTA_TRATAR_PONTO = '/backend/v1/ciafal/nfe/pontos-correcao'

export const MENSAGENS_DIVERGENCIA = {
  validarIndividual: 'Validando divergências da NF-e…',
  validarLote: (n: number) => `Validando divergências de ${n} NF-e…`,
  sucessoIndividual: (n: string, b: number, a: number) =>
    `NF-e ${n}: ${b} bloqueante(s), ${a} atenção — motor executado (dados de demonstração).`,
  sucessoLote: (n: number) => `Divergências validadas para ${n} NF-e (dados de demonstração).`,
  nenhumSelecionada: 'Selecione ao menos uma NF-e para validar divergências.',
} as const

// Executa o motor por NF individual ou em lote (nfe_ids).
export async function executarMotorDivergencias(ids: string[]): Promise<RespostaMotorDivergencias> {
  if (ids.length === 0) throw new Error(MENSAGENS_DIVERGENCIA.nenhumSelecionada)
  return pb.send<RespostaMotorDivergencias>(ROTA_MOTOR_DIVERGENCIAS, {
    method: 'POST',
    body: ids.length === 1 ? { nfe_id: ids[0] } : { nfe_ids: ids },
  })
}

export async function listarDivergencias(nfeId: string): Promise<NfeDivergenciaDetalhe[]> {
  return pb.collection('nfe_divergencias').getFullList<NfeDivergenciaDetalhe>({
    filter: pb.filter('nfe = {:id}', { id: nfeId }),
    sort: '-tipo,item_numero',
    requestKey: null,
  })
}

export async function listarPontosCorrecao(nfeId: string): Promise<NfePontoCorrecao[]> {
  return pb.collection(COLECAO_NFE_PONTOS).getFullList<NfePontoCorrecao>({
    filter: pb.filter('nfe = {:id}', { id: nfeId }),
    sort: '-severidade,item_numero',
    requestKey: null,
  })
}

// Marca o ponto como Tratado (condição de resolução atendida) ou Justificado
// (justificativa + administrador). Auditoria e revalidação no hook.
export async function tratarPontoCorrecao(
  payload: PayloadTratarPonto,
): Promise<{ sucesso: boolean; mensagem: string; liberada_para_entrada?: boolean }> {
  return pb.send(ROTA_TRATAR_PONTO, { method: 'POST', body: payload })
}
