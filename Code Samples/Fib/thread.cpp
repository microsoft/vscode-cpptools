#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <iostream>
#include <thread>

#include "thread.h"

static std::atomic<int> g_tid(0);

static int fib(int n) {
    switch (n) {
        case 0: return 1;
        case 1: return 1;
        default: return (fib(n - 2) + fib(n - 1));
    }
}

void thread_proc()
{
    int tid = g_tid++;

    char thread_name[16];
    std::snprintf(thread_name, sizeof(thread_name), "Thread %d", tid);

    // Random delay, 0.5 - 1.0 sec
    const std::chrono::milliseconds delay(500 + static_cast<int>((static_cast<float>(std::rand()) / static_cast<float>(RAND_MAX)) * 500));

    int i = 0;
    while (i <= 30) {
        std::cout << "Thread " << tid << ": fib(" << i << ") = " << fib(i) << std::endl;
        i++;
        std::this_thread::sleep_for(delay);
    }

    std::cout << thread_name << " exited!" << std::endl;
}
