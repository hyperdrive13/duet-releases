DUET MATRIX GRID @V@ - Windows

1. Unzip the whole folder first (right-click the zip, Extract All). Do not start it from inside the zip.
2. Start "Duet Matrix Grid.exe".
   Windows may say "Windows protected your PC", because the program is not signed: More info, then Run anyway.
3. Open Models and choose a model file (.gguf). No model is included.

What you need
- Windows 10 or 11, 64-bit. Windows 10 may also need the WebView2 Runtime from Microsoft (Windows 11 has it).
- For models on the graphics card: an NVIDIA card (GTX 10 or newer) with a current driver;
  GTX 10 cards need a driver of the 580 series.
  AMD and Intel cards are not supported by the engine yet.
- Nothing else: Node.js and Python with NumPy are in this folder.

Good to know
- The first load of a model takes longer: Duet builds its programs for your card once.
- Your chats and settings are in "Duet Matrix Grid Data" at the top of the drive this folder is on. A new version uses them too.
- Remove it: delete this folder, and that one if you want your data gone.
