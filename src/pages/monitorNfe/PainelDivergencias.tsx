// Painel detalhado de divergências (ETAPA 3) — Modal NF-e × SAP.
// Colunas: Campo | NF-e | SAP | Diferença | Severidade | Correção (+ Tratamento
// para bloqueantes). Ações Tratar/Justificar conforme serviço de pontos.
import { useCallback, useEffect, useState } from 'react'
import pb from '@/lib/pocketbase/client'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Textarea } from '@/components/ui/textarea'
import { Label } from '@/components/ui/label'
import { Progress } from '@/components/ui/progress'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { toast } from '@/hooks/use-toast'
import { cn } from '@/lib/utils'
import {
  executarMotorDivergencias,
  listarDivergencias,
  tratarPontoCorrecao,
} from '@/services/divergenciasNfe'
import type {
  DivergenciaTipo,
  NfeDocumento,
  NfeDivergenciaDetalhe,
  NfePontoCorrecao,
} from '@/types/monitorNfe'

const CORES_SEVERIDADE: Record<DivergenciaTipo, string> = {
  Informativa: 'bg-slate-100 text-slate-600 border-slate-200',
  Atenção: 'bg-amber-50 text-amber-700 border-amber-200',
  Bloqueante: 'bg-red-50 text-red-700 border-red-200',
}

const CORES_TRATAMENTO: Record<string, string> = {
  Pendente: 'bg-slate-100 text-slate-600 border-slate-200',
  Tratada: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  Justificada: 'bg-violet-50 text-violet-700 border-violet-200',
}

const CORES_STATUS_PONTO: Record<string, string> = {
  Aberto: 'bg-slate-100 text-slate-600 border-slate-200',
  Tratado: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  Justificado: 'bg-violet-50 text-violet-700 border-violet-200',
}

const MIN_JUSTIFICATIVA = 15

function rotuloDataHora(iso: string): string {
  if (!iso) return '—'
  const d = new Date(iso.includes('T') ? iso : iso.replace(' ', 'T') + 'Z')
  if (Number.isNaN(d.getTime())) return iso
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

interface PainelDivergenciasProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  doc: NfeDocumento | null
  isAdmin: boolean
  usuario: string
  onAtualizado: (doc: NfeDocumento) => void
}

export function PainelDivergencias({
  open,
  onOpenChange,
  doc,
  isAdmin,
  usuario,
  onAtualizado,
}: PainelDivergenciasProps) {
  const [divergencias, setDivergencias] = useState<NfeDivergenciaDetalhe[]>([])
  const [pontos, setPontos] = useState<NfePontoCorrecao[]>([])
  const [carregando, setCarregando] = useState(false)
  const [processando, setProcessando] = useState<string | null>(null)
  const [justificativa, setJustificativa] = useState('')
  const [pontoJustificar, setPontoJustificar] = useState<NfePontoCorrecao | null>(null)
  const [erroJustificativa, setErroJustificativa] = useState('')

  const carregar = useCallback(async (nfeId: string) => {
    setCarregando(true)
    try {
      const [divs, pts] = await Promise.all([
        listarDivergencias(nfeId),
        listarPontosCorrecao(nfeId),
      ])
      setDivergencias(divs)
      setPontos(pts)
    } catch (err) {
      toast({
        title: 'Erro ao carregar divergências',
        description: err instanceof Error ? err.message : 'Falha inesperada.',
        variant: 'destructive',
      })
    } finally {
      setCarregando(false)
    }
  }, [])

  useEffect(() => {
    if (open && doc) {
      setJustificativa('')
      setPontoJustificar(null)
      setErroJustificativa('')
      void carregar(doc.id)
    }
    if (!open) {
      setDivergencias([])
      setPontos([])
    }
  }, [open, doc, carregar])

  const bloqNaoTratadas = divergencias.filter(
    (d) => d.tipo === 'Bloqueante' && d.status_tratamento === 'Pendente',
  ).length
  const liberada = doc ? doc.status !== 'Com Divergência' || bloqNaoTratadas === 0 : false

  const atualizarDocLocal = (novos: {
    bloqueantes: number
    atencao: number
    informativas: number
  }) => {
    if (!doc) return
    const resumo = {
      bloqueantes: novos.bloqueantes,
      atencao: novos.atencao,
      informativas: novos.informativas,
      atualizado_em: new Date().toISOString(),
    }
    onAtualizado({
      ...doc,
      divergencias_resumo: resumo,
      tem_divergencia: resumo.bloqueantes + resumo.atencao + resumo.informativas > 0,
      divergencia_validada_em: resumo.atualizado_em,
      status:
        resumo.bloqueantes > 0
          ? 'Com Divergência'
          : doc.status === 'Com Divergência'
            ? 'Apta para Entrada'
            : doc.status,
    })
  }

  const revalidar = async () => {
    if (!doc) return
    setProcessando('motor')
    try {
      const resp = await executarMotorDivergencias([doc.id])
      await carregar(doc.id)
      const r = resp.resultados[0]
      if (r) atualizarDocLocal(r)
      toast({
        title: 'Validação concluída',
        description: r
          ? `NF-e ${r.numero}: ${r.bloqueantes} bloqueante(s), ${r.atencao} atenção.`
          : resp.mensagem,
      })
    } catch (err) {
      toast({
        title: 'Erro na validação',
        description: err instanceof Error ? err.message : 'Falha inesperada.',
        variant: 'destructive',
      })
    } finally {
      setProcessando(null)
    }
  }

  const tratar = async (ponto: NfePontoCorrecao) => {
    setProcessando(ponto.id)
    try {
      const resp = await tratarPontoCorrecao({ ponto_id: ponto.id, acao: 'tratar' })
      toast({ title: 'Ponto tratado', description: resp.mensagem })
      await carregar(doc!.id)
    } catch (err) {
      toast({
        title: 'Não foi possível tratar',
        description: err instanceof Error ? err.message : 'Falha inesperada.',
        variant: 'destructive',
      })
    } finally {
      setProcessando(null)
    }
  }

  const confirmarJustificar = async () => {
    if (!pontoJustificar) return
    if (justificativa.trim().length < MIN_JUSTIFICATIVA) {
      setErroJustificativa(`Justificativa deve ter no mínimo ${MIN_JUSTIFICATIVA} caracteres.`)
      return
    }
    setProcessando(pontoJustificar.id)
    try {
      const resp = await tratarPontoCorrecao({
        ponto_id: pontoJustificar.id,
        acao: 'justificar',
        justificativa: justificativa.trim(),
      })
      toast({ title: 'Ponto justificado', description: resp.mensagem })
      setPontoJustificar(null)
      setJustificativa('')
      setErroJustificativa('')
      await carregar(doc!.id)
    } catch (err) {
      setErroJustificativa(err instanceof Error ? err.message : 'Falha inesperada.')
    } finally {
      setProcessando(null)
    }
  }

  if (!doc) return null

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-5xl max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            Divergências — NF-e {doc.numero}/{doc.serie}
          </DialogTitle>
          <DialogDescription>
            {doc.fornecedor_razao_social} · Pedido SAP {doc.pedido_sap || '—'}
          </DialogDescription>
        </DialogHeader>

        {doc.is_simulated && (
          <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
            SAP indisponível — dados de demonstração.
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Badge variant="outline" className={CORES_SEVERIDADE.Bloqueante}>
            {bloqNaoTratadas} bloqueante(s) não tratado(s)
          </Badge>
          <Badge
            variant="outline"
            className={liberada ? CORES_TRATAMENTO.Tratada : CORES_TRATAMENTO.Pendente}
          >
            {liberada ? 'Liberada para entrada' : 'Entrada bloqueada'}
          </Badge>
          <Button
            size="sm"
            variant="outline"
            onClick={revalidar}
            disabled={processando !== null}
            className="ml-auto"
          >
            {processando === 'motor' ? 'Validando…' : 'Revalidar'}
          </Button>
        </div>

        {carregando ? (
          <div className="py-6 space-y-2">
            <Progress value={undefined} />
            <p className="text-sm text-muted-foreground text-center">Carregando divergências…</p>
          </div>
        ) : divergencias.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            Nenhuma divergência registrada para esta NF-e. Use "Revalidar" para executar o motor.
          </p>
        ) : (
          <div className="rounded-md border overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Campo</TableHead>
                  <TableHead>NF-e</TableHead>
                  <TableHead>SAP</TableHead>
                  <TableHead>Diferença</TableHead>
                  <TableHead>Severidade</TableHead>
                  <TableHead>Correção</TableHead>
                  {divergencias.some((d) => d.tipo === 'Bloqueante') && (
                    <TableHead>Tratamento</TableHead>
                  )}
                </TableRow>
              </TableHeader>
              <TableBody>
                {divergencias.map((d) => (
                  <TableRow key={d.id}>
                    <TableCell className="font-medium whitespace-nowrap">
                      {d.campo || d.descricao}
                      {d.item_numero > 0 && (
                        <span className="ml-1 text-xs text-muted-foreground">
                          (item {d.item_numero})
                        </span>
                      )}
                    </TableCell>
                    <TableCell>{d.valor_nfe || '—'}</TableCell>
                    <TableCell>{d.valor_sap || '—'}</TableCell>
                    <TableCell>{d.diferenca || '—'}</TableCell>
                    <TableCell>
                      <Badge variant="outline" className={CORES_SEVERIDADE[d.tipo]}>
                        {d.tipo}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-sm">{d.correcao || d.descricao}</TableCell>
                    {divergencias.some((x) => x.tipo === 'Bloqueante') && (
                      <TableCell>
                        <Badge
                          variant="outline"
                          className={
                            CORES_TRATAMENTO[d.status_tratamento] ?? CORES_TRATAMENTO.Pendente
                          }
                        >
                          {d.status_tratamento}
                        </Badge>
                      </TableCell>
                    )}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}

        {/* Pontos de correção */}
        <div className="mt-2">
          <h3 className="text-sm font-semibold mb-2">Pontos de correção</h3>
          {pontos.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nenhum ponto de correção aberto.</p>
          ) : (
            <ul className="space-y-2">
              {pontos.map((p) => (
                <li
                  key={p.id}
                  className="flex flex-wrap items-center gap-2 rounded-md border px-3 py-2 text-sm"
                >
                  <Badge variant="outline" className={CORES_SEVERIDADE[p.severidade]}>
                    {p.severidade}
                  </Badge>
                  <Badge
                    variant="outline"
                    className={CORES_STATUS_PONTO[p.status] ?? CORES_STATUS_PONTO.Aberto}
                  >
                    {p.status}
                  </Badge>
                  <span className="font-medium">{p.campo}</span>
                  <span className="text-muted-foreground flex-1 min-w-[10rem]">
                    {p.sugestao || p.descricao}
                  </span>
                  {p.status === 'Aberto' ? (
                    <>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={processando !== null}
                        onClick={() => tratar(p)}
                      >
                        Tratar
                      </Button>
                      {isAdmin && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={processando !== null}
                          onClick={() => {
                            setPontoJustificar(p)
                            setJustificativa('')
                            setErroJustificativa('')
                          }}
                        >
                          Justificar
                        </Button>
                      )}
                    </>
                  ) : (
                    <span className="text-xs text-muted-foreground">
                      {p.resolvido_por} · {rotuloDataHora(p.resolvido_em)}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* Justificativa (só admin) */}
        {pontoJustificar && (
          <div className="rounded-md border p-3 space-y-2">
            <Label htmlFor="justificativa-ponto">
              Justificativa para fechar "{pontoJustificar.campo}" sem tratar (mín.{' '}
              {MIN_JUSTIFICATIVA} caracteres)
            </Label>
            <Textarea
              id="justificativa-ponto"
              value={justificativa}
              onChange={(e) => {
                setJustificativa(e.target.value)
                if (erroJustificativa) setErroJustificativa('')
              }}
              rows={3}
              placeholder="Descreva o motivo do fechamento sem tratamento…"
            />
            {erroJustificativa && <p className="text-sm text-destructive">{erroJustificativa}</p>}
            <p className="text-xs text-muted-foreground">
              {justificativa.trim().length}/{MIN_JUSTIFICATIVA} caracteres · usuário: {usuario}
            </p>
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => setPontoJustificar(null)}>
                Cancelar
              </Button>
              <Button size="sm" onClick={confirmarJustificar} disabled={processando !== null}>
                Confirmar
              </Button>
            </div>
          </div>
        )}

        <DialogFooter className={cn('text-xs text-muted-foreground')}>
          {doc.divergencia_validada_em &&
            `Última validação: ${rotuloDataHora(doc.divergencia_validada_em)}`}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
