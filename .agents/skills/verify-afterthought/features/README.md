# Afterthought play map

Use the [skill](../SKILL.md) with synthetic PGNs or **Try the sample position**. Look up the current screen as needed. The [scripted window checks](window.md) are separate.

| What you see | Choices and consequences |
| --- | --- |
| **Choose games** | Import games or open the sample. Toggle the available speeds and adjust either month handle with the arrow keys. Choose **Start practice**. Check the empty, missing-engine, and exhausted messages. |
| **Position hidden** | Choose 5, 8 (default), 12 or 20 seconds. **Start** reveals the position and starts the ring. Before starting, drag **Resize board** or focus it and use arrow keys. The preferred size survives reopening. |
| Ring around the board | Tap a piece and a marked target, or drag. Tap the piece again or press Escape to cancel. Illegal moves leave the clock running. The first legal move received before expiry stops the clock. The piece lands and the position stays on screen for half a second with input locked. A late release counts as no move and skips the pause. |
| **Calculated** | The same position returns without the first choice. A timeout leaves a message. Play without a clock. **Change** clears the provisional move and rating but keeps your optional **Reasoning**. |
| **How sure are you?** | Click or scrub the confidence scale. A move and a rating, including 0%, enable **Compare**. It saves the choices before analysis. Wait while the controls are busy. |
| **Review** | The board waits at the starting position. Select an available row to play its line once. Playback controls then appear. **Intuitive** is disabled after timeout. **Game** is the original move, or the sample continuation. Completed analysis adds grades, scores from White's side and **Best**, which reveals a line. A plus sign is better for White and a minus sign for Black. Mates follow the same signs. Pause a line, pick another row, and use Home to reset the board. **Next position** starts the clock if a fresh board is already waiting. Expand **Reasoning** to read a saved note. |
| **Ask a question** | Open a completed review. You can ask before selecting a line or pause on a move first. Close chat to return to the same place. Only choose **Connect Claude** or send a question during an explicitly requested live check with synthetic positions. The scripted window test supplies a fake Claude. |
| **Import Games** | Choose a source, then start. PGN files also need your name as the files spell it. The summary shows found, added and skipped games with a reason for each skip. **Back to drill** returns to the same drill state while the import continues, and the header reads **Importing**. **Stop import** keeps added games. |

Outside the timed turn, use the study sidebar for themes and the header toggles to restore hidden panels. The first window starts with Sage. At content widths up to 870 px the sidebar opens over the board, Escape dismisses it and the resize handle is hidden. On a typical desktop the window minimum prevents shrinking it that far.

## Recovery

- Leave an imported position during the clock. Check for a different board next and no new result. Leave during calculation and check that **Resume calculation** keeps the draft. If saving fails, keep the window open. Check disk space and try **Compare** again with the same choices.
- If analysis stops, the engine is absent or rejected, or the result cannot be stored, the saved choices survive. Restore the verified engine or disk space as indicated. Choose **Analyze again**. Reopening the same profile also offers that action for unfinished work.
- An import that was stopped, cut off by closing the app or only partly read says so when you reopen **Import Games**. **Retry import** reads the source again and counts games you already have as skipped. Nothing resumes on its own.
- A completed review reopens without the engine. **Retry** resets the sample. **Clear progress** removes practice attempts after confirmation. If clearing fails, check disk access and repeat **Retry**.
