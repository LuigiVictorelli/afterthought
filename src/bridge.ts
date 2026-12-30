import type { Reply as AnalysisReply } from './analyst'
import type { Reply as CoachReply } from './coach'
import type { Move } from './drill'
import type { Request as ImportRequest, Status } from './import'
import type { Facets, PracticeRequest, PracticeStatus } from './practice'
import type { createSession } from './session'

// What the page can ask main for, and what each request gets back.

type Choice = { root: string; uci: string | null; confidence: number | null; note: string }
export type DrillRequest =
  | { kind: 'load' | 'accept' | 'sample' | 'leave' | 'recall' | 'save' | 'analyze' | 'retry' }
  | { kind: 'start'; seconds: number }
  | { kind: 'lock'; root: string; uci: string | null }
  | { kind: 'draft' } & Choice
  | { kind: 'compare'; uci: string; confidence: number } & Choice
export type State = ReturnType<ReturnType<typeof createSession>['view']> & { storageError?: true }
export type Attempt = Exclude<State, { kind: 'none' }>
export type Reviewed = Extract<State, { kind: 'review' | 'failed' }>
type DrillReply<Kind> = Kind extends 'recall' ? { kind: 'recalled'; first: Move | null }
  : Kind extends 'draft' | 'save' ? { unsaved?: boolean | undefined }
    : Kind extends 'leave' ? Extract<State, { kind: 'none' }>
    : Kind extends 'start' | 'compare' | 'retry' ? State | { kind: 'writeFailed' }
      : State

type Unavailable = { kind: 'unavailable' }
export type Library = (Facets | Unavailable) & { sample: 'ready' | 'pending' | 'review' | null }
export type Offer = { kind: 'pick' } | PracticeStatus | Unavailable
export type LibraryReply<Kind> = Kind extends 'facets' ? Library : Kind extends 'clear' ? Facets | Unavailable : Offer

export type AnalysisRequest = { kind: 'leave' } | { kind: 'watch'; ply: number; path: string[]; depth: number }
export type Position = { ply: number; path: string[] }
export type CoachRequest =
  | { kind: 'connect' | 'close' }
  | { kind: 'ask'; question: string; model: string; effort: string } & Position

// The reply depends on the kind. The rest of the request must be exactly what that kind takes.
export type Asking<Request extends { kind: string }, Kind> = { kind: Kind }
  & (Request extends unknown ? Kind extends Request['kind'] ? Omit<Request, 'kind'> & { kind: Kind } : never : never)

export type Bridge = {
  drill: { send<Kind extends DrillRequest['kind']>(request: Asking<DrillRequest, Kind>): Promise<DrillReply<Kind>> }
  practice: { send<Kind extends PracticeRequest['kind']>(request: Asking<PracticeRequest, Kind>): Promise<LibraryReply<Kind>> }
  imports: { send(request: ImportRequest): Promise<Status | Unavailable> }
  analysis: { send(request: AnalysisRequest): Promise<AnalysisReply | undefined> }
  coach: { send(request: CoachRequest): Promise<CoachReply | undefined> }
}

declare global {
  interface Window extends Bridge {}
}
