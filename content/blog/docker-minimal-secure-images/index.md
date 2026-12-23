---
title: 'Building minimal and secure Docker images'
description: 'Docker best practices, step by step: layer caching, multi-stage builds, distroless, non-root users and build secrets, with a small Node.js app.'
date: '2026-12-23'
series: Container security
part: 1
tags:
- Container security
- Docker
keywords:
- secure docker images
- docker best practices
- docker multi-stage build
- distroless nodejs
- docker build secrets
---

Most Dockerfiles are written once, on the day someone needs the app to run in a container. It works, it gets merged, and nobody opens the file again. Meanwhile the image is large, every build is slow, and the app runs as root.

In this post, we will take a Dockerfile like that and improve it one step at a time. First we will make the image small and fast to build, and then we will make it harder to attack.

We will use a small Node.js app, but the same ideas apply to any language. All we need is Docker, Node.js with npm, and a terminal.

We will use Docker here, but the images follow a common standard called OCI, so they also run on Podman and Kubernetes.

## The app

Let us create a small API with Express:

```terminal
$ mkdir notes && cd notes
$ npm init -y
$ npm install express
...
added 65 packages, and audited 66 packages in 5s
...
found 0 vulnerabilities
```

Next, we will create `server.js`:

```js server.js
const express = require("express");
const fs = require("node:fs");

// Read the password from a file if we have one
const file = process.env.DB_PASSWORD_FILE;
const dbPassword = file
  ? fs.readFileSync(file, "utf8").trim()
  : process.env.DB_PASSWORD;

const app = express();

// Only for this lab: shows the current user and if the password was loaded
app.get("/whoami", (_req, res) =>
  res.json({ uid: process.getuid(), dbPasswordLoaded: Boolean(dbPassword) })
);

const server = app.listen(3000, () => console.log("listening on 3000"));

// Stop cleanly when Docker asks us to
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
```

## The Dockerfile we start with

This is a common first attempt. It treats the container like a new server: install Ubuntu, install Node, and copy the code.

```dockerfile
# A full operating system, and "latest" changes over time
FROM ubuntu:latest

RUN apt-get update
RUN apt-get install -y curl

# Runs a script from the internet as root
RUN curl -fsSL https://deb.nodesource.com/setup_26.x | bash -
RUN apt-get install -y nodejs

WORKDIR /app

# Copies everything, including .env and .git
COPY . .
RUN npm install

# No USER line, so the app runs as root
CMD npm start
```

Let us build it and check the size. We will compare it with our final image at the end:

```terminal
$ docker build -t notes:v1 .
[+] Building 57.5s (13/13) FINISHED             docker:desktop-linux
...
$ docker images notes
IMAGE      ID             DISK USAGE   CONTENT SIZE   EXTRA
! notes:v1   4990fab023e3        668MB          170MB
```

`DISK USAGE` is the space the image takes on our computer. `CONTENT SIZE` is the compressed size, which is what we download when we pull it.

## How an image is built

A Docker image is a stack of **layers**. Each instruction that changes files, such as `RUN` or `COPY`, adds a new layer. Let us look at the layers of our image:

```terminal
$ docker history notes:v1 \
>   --format 'table {{.CreatedBy}}\t{{.Size}}'
CREATED BY                                      SIZE
CMD ["/bin/sh" "-c" "npm start"]                0B
RUN /bin/sh -c npm install # buildkit           2.81MB
COPY . . # buildkit                             4.62MB
WORKDIR /app                                    8.19kB
! RUN /bin/sh -c apt-get install -y nodejs # b…   290MB
RUN /bin/sh -c curl -fsSL https://deb.nodeso…   13.4MB
RUN /bin/sh -c apt-get install -y curl # bui…   21.7MB
RUN /bin/sh -c apt-get update # buildkit        47.8MB
...
umoci raw add-layer --image /home/buildd/roc…   117MB
```

Each row is one instruction, and the `SIZE` column shows how much it added. The newest instruction is at the top.

Two facts about layers will help us in the next steps:

1. **A finished layer never changes.** A later step can hide a file, but it cannot remove it from an earlier layer.
2. **Layers travel with the image.** Anyone who can pull the image can read all of them.

## Step 1: choose the right base image

The **base image** is the one we name in `FROM`, and everything else is built on top of it. We do not need a full Ubuntu system to run one Node app. The official Node image already has what we need:

```dockerfile
# Node 26 on a small Debian image
FROM node:26-trixie-slim
WORKDIR /app
COPY . .
RUN npm install
CMD ["node", "server.js"]
```

### Pin the version

It is better to avoid `latest`, because it moves with every new release. Even a specific tag can be updated to point to a different image.

A **digest** is the unique ID of an image, and it always points to the same one. Let us find it:

```terminal
$ docker buildx imagetools inspect node:26-trixie-slim \
>   --format '{{json .Manifest.Digest}}'
"sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e"
```

We get the digest of the image that the tag points to today. For production, we can copy this value, without the quotes, into the `FROM` line:

```dockerfile
FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
```

A pinned image does not receive security updates by itself. A tool such as Renovate or Dependabot can open a pull request when a new version is available.

## Step 2: use the layer cache

**Layer caching** means Docker reuses the layers that have not changed, instead of building them again. When one layer changes, all the layers after it are built again.

This is a problem for us. If we change one line in `server.js`, the `COPY . .` layer changes, so Docker has to run `npm install` again.

To fix this, we can copy the package files first and the code later:

```dockerfile
FROM node:26-trixie-slim
WORKDIR /app

# These files rarely change, so the install step stays cached
COPY package.json package-lock.json ./

# ci: exact versions from the lockfile
# --omit=dev: skip development packages
# --ignore-scripts: stop packages running their own code during install
RUN npm ci --omit=dev --ignore-scripts

# Our code changes often, so it goes last
COPY server.js ./
CMD ["node", "server.js"]
```

Now let us build it, change something in `server.js`, and build again. In the second build, Docker shows `CACHED` next to the install step:

```terminal
$ docker build -t cache-test .
[+] Building 0.4s (10/10) FINISHED              docker:desktop-linux
...
 => CACHED [2/5] WORKDIR /app                                   0.0s
 => CACHED [3/5] COPY package.json package-lock.json ./         0.0s
!  => CACHED [4/5] RUN npm ci --omit=dev --ignore-scripts         0.0s
 => [5/5] COPY server.js ./                                     0.2s
...
```

The rule is simple: **things that rarely change go at the top, and things that change often go at the bottom.**

Some packages need an install script to work. If one of them fails with `--ignore-scripts`, we can allow the script for that package only.

## Step 3: control what enters the build

`COPY . .` can take any file from our project folder. This includes `.git`, `node_modules` and the `.env` file with real passwords.

A `.dockerignore` file controls which files go into the build. Instead of listing every file to block, we can block everything and allow only what we need:

```text .dockerignore
# Block everything
*

# Allow only these files
!package.json
!package-lock.json
!server.js
```

If someone adds a private key to this folder later, it will not end up in the image.

## Step 4: separate build and production

npm keeps a cache after installing packages, and our app does not need it. The first idea is usually to delete it:

```dockerfile
RUN npm ci --omit=dev --ignore-scripts

# This hides the cache, but does not make the image smaller
RUN rm -rf /root/.npm
```

This does not help, because the cache is already saved in the earlier layer.

A **multi-stage build** uses more than one `FROM` in the same Dockerfile, and only the last stage becomes our final image. We can install packages in the first stage, then copy only what we need into the last one:

```dockerfile
# Stage 1: install the packages
FROM node:26-trixie-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

# Stage 2: the image we ship
FROM node:26-trixie-slim
WORKDIR /app

# Copy only the result from stage 1
COPY --from=build /app/node_modules ./node_modules
COPY package.json server.js ./
CMD ["node", "server.js"]
```

The npm cache and temporary files stay behind in the first stage.

Use the same type of image in both stages. Mixing Alpine and Debian can break some packages.

## Step 5: use a minimal production image

Our production stage still has a shell, npm and a package manager. The app does not need them, but an attacker who gets in could use them. We have two good options to remove them.

### Google distroless

**Google distroless** images contain only the app's runtime and the libraries it needs, with no shell or package manager. Only the second stage changes:

```dockerfile
# Stage 2: the nonroot tag runs as a normal user instead of root
FROM gcr.io/distroless/nodejs26-debian13:nonroot
COPY --from=build /app/node_modules /app/node_modules
WORKDIR /app
COPY package.json server.js ./

# This image already starts Node, so we only give the file name
CMD ["server.js"]
```

### Docker Hardened Images

**Docker Hardened Images** are minimal and secure images maintained by Docker. They are free to use, but we need to log in with `docker login dhi.io` first:

```dockerfile
# Stage 1: the -dev image has npm and a shell
FROM dhi.io/node:26-dev AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

# Stage 2: the minimal production image
FROM dhi.io/node:26
COPY --from=build /app/node_modules /app/node_modules
WORKDIR /app
COPY package.json server.js ./

# This image does not start Node for us, so we write it here
CMD ["node", "server.js"]
```

Both options work well. We will continue with distroless, because it does not need an account.

Let us build the distroless version and try to open a shell in it:

```terminal
$ docker build -t notes:distroless .
[+] Building 0.7s (14/14) FINISHED              docker:desktop-linux
...
$ docker run --rm --entrypoint sh notes:distroless
docker: Error response from daemon: failed to create task for
container: failed to create shim task: OCI runtime create failed:
runc create failed: unable to start container process: error during
! container init: exec: "sh": executable file not found in $PATH
```

Docker returns an error saying that `sh` was not found. This makes an attacker's work harder, but it does not make the app safe by itself, because Node is still there and can run code.

When we need to debug, we can attach a temporary shell with `docker debug` or `kubectl debug`, and keep the image clean.

## Step 6: run as a non-root user

Let us check which user our first image runs as:

```terminal
$ docker run --rm notes:v1 id -u
0
```

User `0` is root. By default, root in the container has the same user ID as root on the host. If an attacker escapes from the container, they may have root access to the host too.

The distroless `nonroot` image already runs as user `65532`. It is still good to write it in our Dockerfile, so it stays the same even if someone changes the base image later:

```dockerfile
# We use the number because Kubernetes cannot verify a name
USER 65532:65532
```

The hardened image also runs as a non-root user, but its user ID is 1000, so we do not need this line there.

Our app files still belong to root. This means the app can read its own code, but it cannot change it.

The order matters here. In the distroless Dockerfile, we copy `node_modules` before `WORKDIR`, so root owns the `/app` folder. If `WORKDIR` creates the folder first, it belongs to the non-root user, and the app could replace `server.js` with another file.

## Step 7: keep secrets out of the image

Sometimes a build needs a secret, such as a token for a private npm registry. A common way to pass it is with `ARG`, which lets the Dockerfile take a value from the `docker build` command. This is not safe, because the value stays in the image.

Let us prove it with a bad Dockerfile first. We will use the `ARG` method in it, and name it `Dockerfile.bad`:

```dockerfile Dockerfile.bad
FROM node:26-trixie-slim
WORKDIR /app

# Bad: build arguments are saved in the image history
ARG NPM_TOKEN

# Bad: this writes the token into a layer
RUN echo "//npm.internal.example.com/:_authToken=${NPM_TOKEN}" > .npmrc

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

# Looks safe, but the token still exists in the earlier layer
RUN rm -f .npmrc
```

Now let us build it with a fake token:

```terminal
$ # --build-arg passes the token, -f selects the Dockerfile,
$ # and -t names the image
$ docker build --build-arg NPM_TOKEN=npm_FAKE_123 \
>   -f Dockerfile.bad -t notes:bad .
[+] Building 0.4s (11/11) FINISHED              docker:desktop-linux
...
 1 warning found (use docker --debug to expand):
!  - SecretsUsedInArgOrEnv: Do not use ARG or ENV instructions for
! sensitive data (ARG "NPM_TOKEN") (line 5)
```

The build works, but Docker itself warns us about the `ARG`.

Next, we will open the image layers and look for the token:

```terminal
$ # Export the image and unpack it
$ docker save notes:bad -o bad.tar
$ mkdir bad && tar -xf bad.tar -C bad
$ # Search every layer for the deleted .npmrc file
$ for blob in bad/blobs/sha256/*; do
>   if tar -tf "$blob" 2>/dev/null | grep -q '^app/\.npmrc$'; then
>     tar -xOf "$blob" app/.npmrc
>   fi
> done
! //npm.internal.example.com/:_authToken=npm_FAKE_123
```

The token is still there, even though we deleted the file. If we ever find a real secret this way, the first thing to do is revoke it, because someone may already have a copy.

### The better way: BuildKit secrets

**BuildKit** is the engine that runs behind `docker build`. It comes with Docker, so there is usually nothing extra to install.

BuildKit can lend a secret file to a single `RUN` step. When the step ends, the file is gone, and it is never saved in a layer:

```dockerfile
RUN --mount=type=secret,id=npmrc,target=/root/.npmrc,required=true \
    npm ci --omit=dev --ignore-scripts
```

The second line is the same install command as before. The first line has four parts:

| Part | Meaning |
|---|---|
| `type=secret` | Lend this step a secret file |
| `id=npmrc` | The name of the secret |
| `target=/root/.npmrc` | Where the file appears, which is where npm looks for it |
| `required=true` | Stop the build if the secret is missing |

We will use this in our final Dockerfile.

### Secrets for the running app

A database password is different, because the app needs it only when it runs. We should give it to the container at start, and never put it in the Dockerfile.

In the cloud, we can store it in a secret manager. On AWS, that is Secrets Manager with an IAM role for EC2, ECS or EKS. Azure has Key Vault with managed identities, and Google Cloud has Secret Manager with service accounts.

On a single server without a secret manager, we can keep the password in a file that only our app can read, and mount it into the container. We will do this when we run the final image. Later in this series, we will set it up properly with Docker Compose.

## The final Dockerfile

Let us put everything together:

```dockerfile
# syntax=docker/dockerfile:1
# The line above uses the latest stable Dockerfile features. Keep it first.

# Stage 1: install the packages, with the image pinned by digest
FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS build
WORKDIR /app

# Package files first, so the install step stays cached
COPY package.json package-lock.json ./

# The registry token is available only during this step
# Not using a private registry? Remove the --mount option
RUN --mount=type=secret,id=npmrc,target=/root/.npmrc,required=true \
    npm ci --omit=dev --ignore-scripts

# Stage 2: the image we ship, also pinned by digest
FROM gcr.io/distroless/nodejs26-debian13:nonroot@sha256:1999add58ac3e8267655ac284abb7a518edd4bc39c2d41fa77beb50844421661

# Tells Express and other packages to use production settings
ENV NODE_ENV=production

# Copy only what the app needs
# This comes before WORKDIR, so /app belongs to root
COPY --from=build /app/node_modules /app/node_modules
WORKDIR /app
COPY package.json server.js ./

# Run as a non-root user
USER 65532:65532

# Documents the port. It does not open it.
EXPOSE 3000
CMD ["server.js"]
```

Both `FROM` lines are pinned by digest, as we saw in step 1. These digests are from 23 December 2026, so we should get the current ones with the same command before using this file.

Now let us build it, this time passing the token as a secret:

```terminal
$ # A fake login file for the lab
$ echo "//npm.internal.example.com/:_authToken=npm_FAKE_123" \
>   > /tmp/lab.npmrc
$ # The id must match the id in the Dockerfile
$ docker build --secret id=npmrc,src=/tmp/lab.npmrc -t notes:final .
[+] Building 3.8s (16/16) FINISHED              docker:desktop-linux
...
```

### Checking the result

First, let us search the final image for the token:

```terminal
$ docker save notes:final -o final.tar
$ mkdir final && tar -xf final.tar -C final
$ # Search every layer and the image settings for our fake token
$ for blob in final/blobs/sha256/*; do
>   if { cat "$blob"; tar -xOf "$blob" 2>/dev/null; } |
>     grep -aq 'npm_FAKE_123'; then
>     echo "token found in $blob"
>   fi
> done
$
```

This time it prints nothing, because the token was never saved.

Next, let us run the app, with the database password mounted as a read-only file:

```terminal
$ # .dockerignore keeps this file out of the image
$ echo "lab-password" > db_password
$ docker run --rm -p 127.0.0.1:3000:3000 \
>   -v "$PWD/db_password:/run/secrets/db_password:ro" \
>   -e DB_PASSWORD_FILE=/run/secrets/db_password \
>   notes:final
listening on 3000
```

From another terminal, we can check the user and the password:

```terminal
$ curl -s localhost:3000/whoami
{"uid":65532,"dbPasswordLoaded":true}
```

The app runs as a non-root user, and it has the password without storing it in the image.

Finally, let us compare the size of `v1` and `final`:

```terminal
$ docker images notes
IMAGE              ID             DISK USAGE   CONTENT SIZE   EXTRA
notes:bad          e2e55d96121f        370MB         89.2MB
notes:distroless   a21fe467e989        253MB         62.2MB
! notes:final        0eb28e79ffd1        253MB         62.2MB
notes:v1           4990fab023e3        668MB          170MB
```

On disk, the image went from 668MB to 253MB. The download went from 170MB to 62.2MB.

## Checklist

- Small base image with a specific version, pinned by digest
- Packages installed before the code is copied
- `.dockerignore` that allows only the files we need
- Multi-stage build, with the same type of image in both stages
- Distroless or hardened image for production
- Non-root user, written as a number
- No secrets in `ARG`, `ENV` or any layer
- App secrets given to the container when it starts

## What's next

We do not have to do all of this at once. A multi-stage build, a non-root user and safe secrets are a good place to start.

We now have a small image, but we still do not know every package inside it, or which of them have known vulnerabilities. In part 2, we will generate an SBOM (software bill of materials), which is a list of everything in the image. Then we will scan it, and in part 3 we will work out which results really matter.

Thank you !

## References

1. [Distroless container images](https://github.com/GoogleContainerTools/distroless)
2. [Docker Hardened Images](https://www.docker.com/products/hardened-images/)
