// The parts of cm-chessboard the window uses. The package has no types of its own.
declare module 'cm-chessboard/src/Chessboard.js' {
  type Color = 'w' | 'b'
  type Position = {
    setFen(fen: string): void
    getPiece(square: string): string | null
    clone(): Position
  }
  export const COLOR: { white: 'w'; black: 'b' }
  export const FEN: { start: string; empty: string }
  export class Chessboard {
    constructor(context: HTMLElement, props: { style: { showCoordinates: boolean } })
    state: { position: Position; orientation: Color }
    view: {
      redrawPieces(): void
      handleResize(): void
      getPieceElement(square: string): SVGGElement | null
    }
    getPiece(square: string): string | null
  }
}

declare module '*.wav' {
  const bytes: Uint8Array<ArrayBuffer>
  export default bytes
}
