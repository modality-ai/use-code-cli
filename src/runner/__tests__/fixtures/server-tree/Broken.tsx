"use client";

// Fixture: a client module that cannot load on the server.
throw new Error("browser only");
