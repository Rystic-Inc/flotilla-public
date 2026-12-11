# The Flotilla logo

The mark is **F1, the formation**: five square boxes in a V pointing right, the lead box filled and the other four
outlined. Black and white only. Zach picked it on 2026-12-10 (RYS-10324).

| File | What it is | Where it is used |
| --- | --- | --- |
| `mark.svg` | The mark, black on clear, 64 × 64 | The source. Every page draws it inline in its text colour (`markSvg()` in `src/style.ts`) |
| `mark-reversed.svg` | The mark in white, for a black background | Anywhere the ground is black |
| `lockup.svg` | The mark, then `flotilla` | The top of `README.md` |
| `lockup-reversed.svg` | The lockup in white | `README.md` on a dark GitHub theme |
| `favicon.svg` | The favicon | Every page, inline in its head, and at `/favicon.svg` |
| `mark-16.svg` | All five boxes filled | The 16 px layer of `favicon.ico`, and nothing else |
| `favicon.ico` | 16, 32 and 48 px | `/favicon.ico`, for a browser that takes no SVG icon |
| `apple-touch-icon.png` | 180 px, the mark on white | `/apple-touch-icon.png`, a phone's home screen |

## The lockup

The mark, then the word `flotilla` in lower case, in the style sheet's monospace stack (`--mono`), weight 700,
letter-spacing -0.03em. The mark is 1.4 times the word's size, with 0.35 of the word's size between them. On a page
it is the style sheet's `.lockup` (`src/ui/style.css`): a page writes `<!-- lockup -->` where it goes and sets its size
with `font-size`. It sits top left: in the board's header (which setup shares), above the tree's heading, and at the
top of the sign-in card.

## Small sizes

The outlined boxes blur below about 24 px. So, as the ticket says, the 16 px favicon fills all five boxes:
`favicon.svg` switches to the filled boxes when it is drawn 16 px wide or less, and the 16 px layer of `favicon.ico` is
drawn from `mark-16.svg`. Any larger size is the mark as drawn. On a dark browser theme `favicon.svg` turns white
(the reversed mark).

## Making the bitmaps again

After a change to an SVG, with `rsvg-convert` (librsvg) and ImageMagick:

```bash
cd src/ui/logo
t=$(mktemp -d)
rsvg-convert -w 16 -h 16 mark-16.svg -o "$t/16.png"
rsvg-convert -w 32 -h 32 mark.svg -o "$t/32.png"
rsvg-convert -w 48 -h 48 mark.svg -o "$t/48.png"
convert "$t/16.png" "$t/32.png" "$t/48.png" -strip favicon.ico
rsvg-convert -w 132 -h 132 mark.svg -o "$t/132.png"
convert -size 180x180 xc:white "$t/132.png" -gravity center -composite -strip -define png:exclude-chunks=date,time apple-touch-icon.png
```
