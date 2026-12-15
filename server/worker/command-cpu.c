// Node reaps its children without exposing wait4 usage. Keep the timing pipe
// private to this parent, so child output cannot supply a measurement.
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

int main(int argc, char **argv) {
    if (argc < 2) {
        return 127;
    }
    int report = fcntl(3, F_SETFD, FD_CLOEXEC) == 0;
    pid_t pid;
    int error = posix_spawnp(&pid, argv[1], NULL, NULL, argv + 1, environ);
    if (error) {
        errno = error;
        perror(argv[1]);
        return 127;
    }

    int status;
    struct rusage usage;
    while (wait4(pid, &status, 0, &usage) < 0) {
        if (errno != EINTR) {
            return 1;
        }
    }
    if (report) {
        signal(SIGPIPE, SIG_IGN);
        long long us = (usage.ru_utime.tv_sec + usage.ru_stime.tv_sec) * 1000000LL
                     + usage.ru_utime.tv_usec + usage.ru_stime.tv_usec;
        dprintf(3, "%lld\n", us);
    }
    return WIFEXITED(status) ? WEXITSTATUS(status) : 1;
}
