// The time-skipping test server has no bind option and listens on every interface. Loaded with
// DYLD_INSERT_LIBRARIES, this turns a wildcard TCP bind into 127.0.0.1 and leaves every other bind alone.
#include <netinet/in.h>
#include <string.h>
#include <sys/socket.h>

static int loopback_bind(int fd, const struct sockaddr *a, socklen_t n) {
  if (a && a->sa_family == AF_INET6 && n >= sizeof(struct sockaddr_in6)) {
    struct sockaddr_in6 s;
    memcpy(&s, a, sizeof s);
    if (IN6_IS_ADDR_UNSPECIFIED(&s.sin6_addr)) {
      static const unsigned char v4[16] = {0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 127, 0, 0, 1};
      memcpy(&s.sin6_addr, v4, 16);
      return bind(fd, (struct sockaddr *)&s, sizeof s);
    }
  } else if (a && a->sa_family == AF_INET && n >= sizeof(struct sockaddr_in)) {
    struct sockaddr_in s;
    memcpy(&s, a, sizeof s);
    if (s.sin_addr.s_addr == htonl(INADDR_ANY)) {
      s.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
      return bind(fd, (struct sockaddr *)&s, sizeof s);
    }
  }
  return bind(fd, a, n);
}

__attribute__((used, section("__DATA,__interpose"))) static struct { const void *to, *from; } swap = {loopback_bind, bind};
