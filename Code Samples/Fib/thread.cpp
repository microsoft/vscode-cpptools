#include <iostream>
#include <thread>
#include <chrono>
#include <cstdio>
#include <pthread.h>

#include "thread.h"

static int fib(int n){
    switch (n) {
        case 0: return 1;
        case 1: return 1;
        default: return (fib(n-2) + fib(n-1));
    }
}

void thread_proc(int tid)
{
    char thread_name[16];
    snprintf(thread_name, sizeof(thread_name), "Thread %d", tid);

    // std::thread can't name a thread, so use the native call to keep the
    // names visible in the debugger's Threads and Call Stack views.
#ifdef __APPLE__
    pthread_setname_np(thread_name);
#else
    pthread_setname_np(pthread_self(), thread_name);
#endif

    // Delay of 0.5 - 0.95 sec, different for each thread
    std::chrono::milliseconds delay(500 + tid * 50);
    std::this_thread::sleep_for(delay);

    volatile int i = 0;
    while (i <= 30) {
        std::cout << "Thread " << tid << ": fib(" << i << ") = " << fib(i) << std::endl;
        i++;
        std::this_thread::sleep_for(delay);
    }

    std::cout << thread_name << " exited!" << std::endl;
}
