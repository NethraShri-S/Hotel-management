
const { chromium } = require('playwright');
const fs = require('fs');

async function main() {
    // 1. Open existing browser profile
    const context = await chromium.launchPersistentContext(
        './booking-browser-profile',
        {
            headless: false
        }
    );

    const page = context.pages()[0] || await context.newPage();

    try {
        // 2. Open your hotel homepage
        await page.goto('https://admin.booking.com/hotel/hoteladmin/extranet_ng/manage/home.html?hotel_id=4690834&lang=xu&ses=d08105be7ac6f6605657102899f6f539', {
            waitUntil: 'domcontentloaded',
            timeout: 60000
        });

        // 3. Wait for page content
        await page.locator('body').waitFor({
            state: 'visible',
            timeout: 30000
        });

        await page.waitForTimeout(3000);

        console.log('Homepage loaded:', await page.title());

        // 4. Extract homepage information
        const homepageData = await page.evaluate(() => {

            const getVisibleText = (elements) => {
                return Array.from(elements)
                    .filter(el => {
                        return el.offsetWidth > 0 ||
                               el.offsetHeight > 0;
                    })
                    .map(el => el.innerText.trim())
                    .filter(Boolean);
            };

            // Page headings
            const headings = getVisibleText(
                document.querySelectorAll('h1, h2, h3, h4, h5, h6')
            );

            // Navigation items
            const navigation = getVisibleText(
                document.querySelectorAll(
                    'nav a, nav button, ' +
                    '[data-test-id="navigation-top-item"]'
                )
            );

            // Visible buttons
            const buttons = getVisibleText(
                document.querySelectorAll('button')
            );

            // Links (remove query parameters for security)
            const links = Array.from(
                document.querySelectorAll('a')
            )
                .filter(el =>
                    el.offsetWidth > 0 || el.offsetHeight > 0
                )
                .map(el => ({
                    text: el.innerText.trim(),
                    url: el.href
                        ? new URL(el.href).origin +
                          new URL(el.href).pathname
                        : null
                }))
                .filter(el => el.text);

            return {
                pageTitle: document.title,
                extractedAt: new Date().toISOString(),
                headings,
                navigation,
                buttons,
                links
            };
        });

        // 5. Save extracted data as JSON
        fs.writeFileSync(
            'booking_homepage_data.json',
            JSON.stringify(homepageData, null, 2),
            'utf8'
        );

        console.log('\nExtraction successful!');
        console.log('File saved: booking_homepage_data.json');

        console.log('\nExtracted information:');
        console.log(JSON.stringify(homepageData, null, 2));

    } catch (error) {
        console.error('Extraction failed:', error.message);
    }

    console.log('\nBrowser remains open. Press Ctrl+C to stop.');
    await new Promise(() => {});
}

main();
