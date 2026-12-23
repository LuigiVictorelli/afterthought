# Afterthought play map

Use the [skill](../SKILL.md) to explore one synthetic position as Black. Look up the current screen as needed. The [scripted window checks](window.md) are separate.

| What you see | Choices and consequences |
| --- | --- |
| **Position hidden** | Choose 5, 8 (default), 12 or 20 seconds. **Start** reveals the position and starts the ring. Before starting, drag **Resize board** or focus it and use arrow keys. The preferred size survives reopening. |
| Ring around the board | Tap a piece and a marked target, or drag. Tap the piece again or press Escape to cancel. Illegal moves leave the clock running. The first legal move received before expiry stops the clock. The piece lands and the position stays on screen for half a second with input locked. A late release counts as no move and skips the pause. |
| **Calculated** | The same position returns without the first choice. A timeout leaves a message. Play without a clock. **Change** clears the provisional move and rating but keeps your optional **Reasoning**. |
| **How sure are you?** | Click or scrub the confidence scale. A move and a rating, including 0%, enable **Compare**. It saves the choices before analysis. Wait while the controls are busy. |
| **Review** | Replay available rows from the starting position. **Intuitive** is disabled after timeout. **Game** is synthetic. Completed analysis adds Black's scores and **Best**, which reveals a line. **Reset board** only ends replay. Expand **Reasoning** to read a saved note. |
| **Import Games** | Choose a source, then start. The summary shows found, added and skipped games with a reason for each skip. **Back to drill** returns to the same drill state while the import continues, and the header reads **Importing**. **Stop import** keeps added games. |

Outside the timed turn, use the study sidebar for themes and the header toggles to restore hidden panels. A new window starts with Sage. At content widths up to 870 px the sidebar opens over the board, Escape dismisses it and the resize handle is hidden. On a typical desktop the window minimum prevents shrinking it that far.

## Recovery

- Before a successful save, closing discards the draft. If saving fails, keep the window open. Check disk space and try **Compare** again with the same choices.
- If analysis stops, the engine is absent or rejected, or the result cannot be stored, the saved choices survive. Restore the verified engine or disk space as indicated. Choose **Analyze again**. Reopening the same profile also offers that action for unfinished work.
- An import that was stopped, cut off by closing the app or only partly read says so when you reopen **Import Games**. **Retry import** reads the source again and counts games you already have as skipped. Nothing resumes on its own.
- A completed review reopens without the engine. **Retry** in calculation or review clears the attempt and returns to setup. If clearing fails, check disk access and repeat **Retry**.
