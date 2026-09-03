<template>
    <main class="auth-page">
        <form class="card form" @submit.prevent="submit">
            <h1>Practitioner sign in</h1>
            <p class="muted">
                Access is available only after a developer approves your
                application.
            </p>
            <label>Email<input v-model="email" type="email" required /></label>
            <label
                >Password<input v-model="password" type="password" required
            /></label>
            <p v-if="error" class="error">{{ error }}</p>
            <button :disabled="busy">
                {{ busy ? 'Signing in…' : 'Sign in' }}
            </button>
            <RouterLink to="/apply">Apply for practitioner access</RouterLink>
        </form>
    </main>
</template>

<script setup>
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import { login } from '../api/client.js';
const router = useRouter();
const email = ref('');
const password = ref('');
const error = ref('');
const busy = ref(false);
async function submit() {
    busy.value = true;
    error.value = '';
    try {
        await login(email.value, password.value);
        router.push('/users');
    } catch (reason) {
        error.value = reason.message;
    } finally {
        busy.value = false;
    }
}
</script>
