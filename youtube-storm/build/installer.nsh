; ---------------------------------------------------------------------------
; V - custom NSIS installer dialog (electron-builder includes this file
; through build.nsis.include). customInit runs before the install starts, so
; the person sees this first and knows what they are agreeing to.
;
; Plain ASCII on purpose: the NSIS compiler reads this file with a fixed code
; page, and curly quotes or em dashes come out as mojibake in the dialog.
; ---------------------------------------------------------------------------

!macro customInit
  MessageBox MB_ICONINFORMATION|MB_OK \
    "Welcome to V.$\n$\nA frosted-glass YouTube Music player: your own looping video backdrops, Vencord-style .css themes, a 10-band EQ, and a floating 3D widget that sits on top of everything else you are doing.$\n$\nTip: press Ctrl + Shift + W at any time to flip between the full player and the floating widget. Backgrounds and themes live in folders you can edit."

  MessageBox MB_ICONINFORMATION|MB_OK \
    "One honest heads-up before installing.$\n$\nV is an independent app signed by its author, not by a paid Microsoft certificate. Windows Defender SmartScreen cannot recognise that kind of signature, so on the very first launch it may show a blue 'Windows protected your PC' screen. That warning is about the missing certificate, not about this app.$\n$\nIf you see it: click More info, then Run anyway.$\n$\nWhat the app touches: your YouTube Music session, your background clips and your themes are stored only in your own V folder inside Roaming. On first run the installer's starter backdrop, its still frame and three themes are copied into that folder, so they are yours to edit or delete. Network traffic goes between you and Google/YouTube for playback and sign-in, nothing else. The optional 'import browser session' button reads YouTube cookies from your own browser only when you press it, with that browser closed - it exists because Google blocks sign-in inside embedded browsers."
!macroend
