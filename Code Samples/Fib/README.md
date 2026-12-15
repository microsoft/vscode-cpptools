# Fib

This code sample is to show debugging. It starts 10 named threads with `std::thread`, and each one prints Fibonacci numbers, so you can see the threads by name in the Threads and Call Stack views.

## Building

Press **F5** to build and start debugging. Before that, update the `.vscode` folder for your setup:

- `tasks.json`: on Windows, set the path to the MinGW or Cygwin `bin` folder that has `g++`.
- `launch.json`: on Windows, set `miDebuggerPath` to your `gdb`.

To build by hand:

```bash
# Linux
g++ -g *.cpp -pthread --std=c++11 -o fib.out

# macOS
g++ -g *.cpp --std=c++11 -o fib.out

# Windows
build.cmd <Path/To/MinGW/Cygwin/Bin/Folder> fib.exe
```

`std::thread` has no way to name a thread, so `thread.cpp` calls `pthread_setname_np` to set the names.
