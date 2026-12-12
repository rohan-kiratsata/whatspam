import { describe, expect, it } from 'vitest'
import { classifyText, detectOtp } from '../src/classifier/rules.js'

const cat = (t: string, ctx = {}) => classifyText(t, ctx).category

describe('spec examples', () => {
  it('Black Friday sale → promotional', () => expect(cat('Black Friday sale, flat 50% off')).toBe('promotional'))
  it('credit card overdue → important', () => expect(cat('Your credit card payment is overdue. Pay now')).toBe('important'))
  it('instant loan ad → promotional', () => expect(cat('Get an instant loan. Apply now')).toBe('promotional'))
  it('loan application status → important', () => expect(cat('Your loan application is under review')).toBe('important'))
})

describe('promotional', () => {
  it.each([
    'GIVA Diwali Sale is LIVE! Up to 60% off on silver jewellery. Shop now: https://giva.co/x',
    'Use code SAVE20 to get extra 20% off on your first order. T&C apply',
    'Congratulations! You are pre-approved for a personal loan of up to Rs 5,00,000 at low interest. Apply now',
    'New arrivals just dropped 🔥 Free shipping on all orders. Limited time only!',
    'Cyber Monday deals: buy 1 get 1 free on all sneakers. Hurry!',
    'Reply STOP to unsubscribe. Mega sale ends tonight, flat 40% off',
    'Get a lifetime free credit card with 5% cashback. Apply now',
  ])('%s', (t) => expect(cat(t)).toBe('promotional'))

  it('Hindi marketing', () => expect(cat('दिवाली धमाका सेल! सभी उत्पादों पर 50% छूट, अभी खरीदें')).toBe('promotional'))
  it('Hinglish marketing', () => expect(cat('Bumper sale! Sabse saste daam, abhi order karein. Offer sirf aaj ke liye')).toBe('promotional'))
  it('Hinglish loan bait', () => expect(cat('Turant loan paayein, ghar baithe. Apply now')).toBe('promotional'))
  it('custom promo keyword', () => expect(cat('Hello from GIVA', { promoKeywords: ['giva'] })).toBe('promotional'))
})

describe('important (transactional) wins over promotional keywords', () => {
  it.each([
    ['EMI reminder', 'Your EMI of Rs 4,500 for loan a/c XX1234 is due on 05-Dec. Please maintain sufficient balance.'],
    ['EMI overdue', 'Reminder: EMI overdue for your home loan. Pay immediately to avoid late fee.'],
    ['credit card statement', 'Your HDFC credit card statement is generated. Total amount due Rs 12,340, minimum due Rs 620 by 12 Dec.'],
    ['bank debit with cashback footer', 'Rs 2,500 debited from A/c XX4321 on 01-Dec via UPI. Avl bal Rs 10,200. Get 10% cashback on next recharge!'],
    ['bank credit', 'INR 50,000.00 credited to your account XX9876 by NEFT. Available balance INR 1,20,000.'],
    ['OTP', '483920 is your OTP for login. Do not share it with anyone.'],
    ['OTP 2', 'Your verification code is 1234'],
    ['security alert', 'New login to your account from Chrome on Windows. If this was not you, reset your password.'],
    ['order shipped', 'Your order #OD12345 has been shipped and will arrive tomorrow.'],
    ['out for delivery', 'Your package is out for delivery today. Delivery OTP: 4821'],
    ['refund', 'Refund of Rs 799 has been initiated to your original payment method.'],
    ['insurance', 'Premium of Rs 15,000 for policy no. 123456 is due on 10 Jan.'],
    ['application', 'Your application number 88123 has been approved.'],
    ['KYC', 'Your KYC is verified successfully.'],
    ['booking', 'Booking confirmed! PNR 4512345678 for train 12951.'],
    ['Hindi debit', 'आपके खाते से ₹500 डेबिट किए गए हैं।'],
    ['protected keyword', 'Hi, about the Acme project report'],
  ])('%s', (name, t) => expect(cat(t, name === 'protected keyword' ? { protectedKeywords: ['acme project'] } : {})).toBe('important'))

  it('detects OTP', () => expect(detectOtp('123456 is your OTP')).toBe(true))
})

describe('unknown / not spam', () => {
  it.each([
    'Hi, is this Asha? I got your number from Priya',
    'Hey! Are we still meeting at 6?',
    'Can you send the document?',
    'Good morning',
  ])('%s', (t) => expect(cat(t)).toBe('unknown'))

  it('single weak word is not enough', () => expect(cat('I can offer you a ride tomorrow')).toBe('unknown'))
  it('empty text', () => expect(cat('')).toBe('unknown'))
})
