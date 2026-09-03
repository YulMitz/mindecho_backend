import { createRouter, createWebHashHistory } from 'vue-router';
import { hasSession } from '../api/client.js';

const router = createRouter({
    history: createWebHashHistory(),
    routes: [
        { path: '/', redirect: () => (hasSession() ? '/users' : '/login') },
        { path: '/login', component: () => import('../views/LoginView.vue') },
        {
            path: '/apply',
            component: () => import('../views/ApplicationView.vue'),
        },
        {
            path: '/users',
            component: () => import('../views/UsersView.vue'),
            meta: { requiresAuth: true },
        },
        {
            path: '/users/:userId/metrics',
            component: () => import('../views/UserMetricsView.vue'),
            meta: { requiresAuth: true },
        },
    ],
});

router.beforeEach((to) => {
    if (to.meta.requiresAuth && !hasSession()) return '/login';
});

export default router;
